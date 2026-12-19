"""Agent 会话服务 - 基于 claude-agent-sdk ClaudeSDKClient

模式移植自 infer-web 的 ModalEditorService：
- 每 session 一个常驻 Claude CLI 子进程（_sessions 内存字典）
- lock 串行化同一 session 的 turn
- 空闲清理 + 中断支持
- 差异：工具面只有编辑器 MCP 工具（无文件系统/Bash），无权限回调
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncGenerator, Sequence
from dataclasses import dataclass, field

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    ResultMessage,
    StreamEvent as SDKStreamEvent,
    TextBlock,
    ThinkingBlock,
    ToolUseBlock,
)
from claude_agent_sdk._errors import (
    CLIConnectionError,
    CLIJSONDecodeError,
    CLINotFoundError,
    ProcessError,
)

from . import config, db
from .editor_bridge import build_editor_mcp_server, format_change_summary
from .system_prompt import EDITOR_SYSTEM_PROMPT

logger = logging.getLogger("agent-gateway.agent")

OPENCUT_MCP_TOOLS = [
    "mcp__opencut__list_commands",
    "mcp__opencut__get_editor_state",
    "mcp__opencut__execute_command",
    "mcp__opencut__get_preview_frame",
    "mcp__opencut__get_preview_sequence",
    "mcp__opencut__read_media",
    "mcp__opencut__understand_audio",
    "mcp__opencut__supply_media_window",
    "mcp__opencut__judge_visual",
    "mcp__opencut__judge_route",
    "mcp__opencut__add_media",
    "mcp__opencut__preview_html",
    "mcp__opencut__fx_components",
    "mcp__opencut__music_skill",
    "mcp__opencut__sfx_skill",
    "mcp__opencut__speech_skill",
]


class PendingTurnError(RuntimeError):
    pass


async def _user_message(
    session_id: str, message: str, images: Sequence[tuple[str, str]]
) -> AsyncGenerator[dict, None]:
    """带图片的用户消息：SDK 的流式输入模式接受 Anthropic content block 列表。

    空文本块会被 API 拒绝，所以只在有文字时才追加 text block（允许只发图片）。
    """
    content: list[dict] = []
    if message.strip():
        content.append({"type": "text", "text": message})
    content.extend(
        {
            "type": "image",
            "source": {"type": "base64", "media_type": media_type, "data": data},
        }
        for media_type, data in images
    )
    yield {
        "type": "user",
        "message": {"role": "user", "content": content},
        "parent_tool_use_id": None,
        "session_id": session_id,
    }


@dataclass
class StreamEvent:
    event: str
    data: dict

    def to_sse(self) -> str:
        return f"event: {self.event}\ndata: {json.dumps(self.data, ensure_ascii=False)}\n\n"


@dataclass
class SessionInfo:
    session_id: str
    project_id: str
    user_id: str
    created_at: float
    turn_count: int = 0
    total_cost_usd: float = 0.0
    is_active: bool = True


@dataclass
class _SessionState:
    session_id: str
    project_id: str
    user_id: str
    created_at: float
    turn_count: int = 0
    total_cost_usd: float = 0.0
    is_active: bool = True
    client: ClaudeSDKClient | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    last_activity: float = 0.0
    interrupted: bool = False
    # SDK 消息流由常驻消息泵消费后写入此队列，轮次从队列取消息。
    # 好处：客户端断流后消息泵继续消费，残留消息在下一轮开始前被丢弃，
    # 不会像直接迭代 receive_response() 那样被下一轮误当成自己的结果。
    messages: asyncio.Queue = field(default_factory=asyncio.Queue)
    pump_task: asyncio.Task | None = None
    # 是否有已发出 query、尚未收到 ResultMessage 的回合（由消息泵在 Result 入队后清除）。
    # 断流回合可能正卡在长工具调用上、队列暂时为空，残留判断必须看它而不是看队列。
    turn_open: bool = False
    change_log: list[dict] = field(default_factory=list)
    original_user_messages: list[str] = field(default_factory=list)

    def __post_init__(self):
        if self.last_activity == 0.0:
            self.last_activity = self.created_at or time.time()

    def to_info(self) -> SessionInfo:
        return SessionInfo(
            session_id=self.session_id,
            project_id=self.project_id,
            user_id=self.user_id,
            created_at=self.created_at,
            turn_count=self.turn_count,
            total_cost_usd=self.total_cost_usd,
            is_active=self.is_active,
        )


class AgentService:
    """OpenCut 编辑器 Agent 多轮对话服务"""

    def __init__(self):
        self._sessions: dict[str, _SessionState] = {}

    async def create_session(
        self,
        *,
        session_id: str,
        project_id: str,
        user_id: str,
        resume: bool = False,
    ) -> str:
        """创建（或恢复）一个 Agent session，启动常驻 Claude CLI 子进程"""
        existing = self._sessions.get(session_id)
        if existing:
            if existing.is_active:
                return session_id
            # 失活会话重建前先关闭旧 client：消息泵异常退出时 CLI 子进程可能仍存活
            await self.close_session(session_id)

        data_dir = config.AGENT_DATA_DIR / session_id
        config_dir = data_dir / "claude-config"
        config_dir.mkdir(parents=True, exist_ok=True)
        settings_path = config_dir / "settings.json"
        if not settings_path.exists():
            settings_path.write_text(
                json.dumps({"hasCompletedOnboarding": True}, ensure_ascii=False, indent=2)
                + "\n",
                encoding="utf-8",
            )

        agent_env = dict(config.AGENT_ENV)
        # CLI 会话数据落盘位置固定，Gateway 重启后 resume 才能找回上下文
        agent_env["CLAUDE_CONFIG_DIR"] = str(config_dir)
        change_log: list[dict] = []
        original_user_messages: list[str] = []
        if resume:
            rows = await db.fetch(
                "SELECT content FROM agent_messages "
                "WHERE session_id = $1 AND role = 'user' ORDER BY created_at, id",
                session_id,
            )
            original_user_messages.extend(row["content"] for row in rows)

        options = ClaudeAgentOptions(
            system_prompt=EDITOR_SYSTEM_PROMPT,
            cwd=str(data_dir),
            model=config.AGENT_MODEL,
            tools=OPENCUT_MCP_TOOLS,
            mcp_servers={
                "opencut": build_editor_mcp_server(
                    session_id,
                    change_log=change_log,
                    original_user_messages=original_user_messages,
                )
            },
            env=agent_env,
            # 服务端自动化场景无确认通道，工具面已由 tools 限定为编辑器 MCP 工具
            permission_mode="bypassPermissions",
            resume=session_id if resume else None,
            session_id=session_id if not resume else None,
            stderr=lambda line: logger.error(f"[Agent STDERR] {line}"),
            # 工具结果（截图/大型工程状态）可能超过默认 1MB 的 JSON 消息缓冲
            max_buffer_size=8 * 1024 * 1024,
            # 增量流式：CLI 推送 stream_event（thinking/text delta），
            # 前端可实时显示"思考中"与逐字输出，而不是等整条消息生成完
            include_partial_messages=True,
        )
        client = ClaudeSDKClient(options=options)

        state = _SessionState(
            session_id=session_id,
            project_id=project_id,
            user_id=user_id,
            created_at=time.time(),
            client=client,
            change_log=change_log,
            original_user_messages=original_user_messages,
        )
        self._sessions[session_id] = state

        try:
            await client.connect()
        except (CLINotFoundError, ProcessError, CLIConnectionError, CLIJSONDecodeError) as e:
            self._sessions.pop(session_id, None)
            logger.error(f"[Agent] 创建 session 失败: {type(e).__name__}: {e}")
            raise RuntimeError(f"创建 Agent 会话失败: {e}") from e
        except Exception as e:
            self._sessions.pop(session_id, None)
            logger.error(f"[Agent] 创建 session 未知异常: {type(e).__name__}: {e}")
            raise

        # 启动常驻消息泵：唯一消费者，断流后仍持续消费 SDK 消息流
        state.pump_task = asyncio.create_task(self._message_pump(session_id))

        logger.info(
            f"[Agent] Session 已创建: {session_id[:8]}, project={project_id}, resume={resume}"
        )
        return session_id

    async def send_message_stream(
        self,
        session_id: str,
        message: str,
        images: Sequence[tuple[str, str]] = (),
    ) -> AsyncGenerator[StreamEvent, None]:
        """
        事件类型：
        - text: 文本片段 {"text": "..."}
        - thinking: 思考过程 {"thinking": "..."}
        - tool_use: 工具调用 {"tool": "execute_command", "summary": "timeline.split_elements"}
        - result: 完成 {"cost_usd": ..., "turn_number": ..., "interrupted": bool}
        - error: 错误 {"error": "...", "recoverable": bool?}
        images: [(media_type, base64_data), ...]，随本轮用户消息一起发给模型。
        """
        state = self._sessions.get(session_id)
        if not state:
            # 内存态缺失（服务重启/热重载后）：从 DB 反查会话元信息，恢复常驻 CLI 上下文
            row = await db.fetchrow(
                "SELECT project_id, user_id FROM agent_sessions WHERE session_id = $1",
                session_id,
            )
            if not row:
                yield StreamEvent(
                    event="error", data={"error": f"Session 不存在: {session_id}"}
                )
                return
            has_history = (
                await db.fetchval(
                    "SELECT 1 FROM agent_messages WHERE session_id = $1 LIMIT 1",
                    session_id,
                )
                is not None
            )
            try:
                await self.create_session(
                    session_id=session_id,
                    project_id=row["project_id"],
                    user_id=row["user_id"],
                    resume=has_history,
                )
                state = self._sessions[session_id]
            except Exception as e:
                yield StreamEvent(
                    event="error", data={"error": f"Session 无法恢复: {e}"}
                )
                return
        if not state.is_active:
            try:
                await self.create_session(
                    session_id=state.session_id,
                    project_id=state.project_id,
                    user_id=state.user_id,
                    resume=True,
                )
                state = self._sessions[session_id]
            except Exception as e:
                yield StreamEvent(event="error", data={"error": f"Session 无法恢复: {e}"})
                return
        if not state.client:
            yield StreamEvent(event="error", data={"error": f"Session 未初始化: {session_id}"})
            return

        if state.turn_count >= config.MAX_TURNS_PER_SESSION:
            yield StreamEvent(
                event="error",
                data={
                    "error": f"已达到最大对话轮次 ({config.MAX_TURNS_PER_SESSION})，请新建对话",
                    "max_turns_reached": True,
                    "turn_number": state.turn_count,
                },
            )
            return

        async with state.lock:
            interrupted = False
            state.interrupted = False
            # 增量流式状态：saw_delta 标记本轮是否收到过增量事件
            # （用于跳过完整消息里的文本块，避免与增量重复输出）
            saw_delta = False
            thinking_status_sent = False
            try:
                # 丢弃上一轮残留（断流后消息泵仍在消费，队列里可能留有旧消息）
                dropped = await self._discard_pending_messages(state)
                if dropped:
                    logger.info(f"[Agent] [{session_id[:8]}] 丢弃上一轮残留消息: {dropped} 条")

                # 图片不落库：纯图片消息补一句标记，历史里才不会是空气泡。
                # 只改落库文本，模型输入仍是原 message（图片走 CLI transcript）。
                stored_message = (
                    f"（附 {len(images)} 张图片）"
                    if images and not message.strip()
                    else message
                )
                await db.execute(
                    "INSERT INTO agent_messages (session_id, role, content, created_at) "
                    "VALUES ($1, 'user', $2, $3)",
                    session_id,
                    stored_message,
                    time.time(),
                )
                state.original_user_messages.append(stored_message)
                state.change_log.clear()
                state.turn_open = True
                if images:
                    await state.client.query(_user_message(session_id, message, images))
                else:
                    await state.client.query(message)

                cost_usd = 0.0
                while True:
                    msg = await state.messages.get()
                    if msg is None:
                        # 消息泵已退出（CLI 进程结束/连接断开）
                        logger.warning(
                            f"[Agent] [{session_id[:8]}] 消息泵已退出，本轮提前结束"
                        )
                        state.is_active = False
                        yield StreamEvent(
                            event="error",
                            data={"error": "Agent 连接已断开，请重试", "recoverable": True},
                        )
                        break
                    if isinstance(msg, SDKStreamEvent):
                        event = msg.event or {}
                        event_type = event.get("type")
                        if event_type == "content_block_start":
                            block = event.get("content_block") or {}
                            if block.get("type") == "thinking":
                                thinking_status_sent = False
                        elif event_type == "content_block_delta":
                            delta = event.get("delta") or {}
                            delta_type = delta.get("type")
                            if delta_type == "text_delta":
                                text = delta.get("text") or ""
                                if text:
                                    saw_delta = True
                                    yield StreamEvent(event="text", data={"text": text})
                            elif delta_type == "thinking_delta":
                                saw_delta = True
                                # 每个 thinking 块只推一次状态事件，避免刷屏
                                if not thinking_status_sent:
                                    thinking_status_sent = True
                                    yield StreamEvent(
                                        event="thinking", data={"thinking": "思考中"}
                                    )
                    elif isinstance(msg, AssistantMessage):
                        for block in msg.content:
                            if isinstance(block, TextBlock):
                                if saw_delta:
                                    continue  # 已按增量推送过，跳过完整消息避免重复
                                yield StreamEvent(event="text", data={"text": block.text})
                            elif isinstance(block, ThinkingBlock):
                                if saw_delta:
                                    continue
                                yield StreamEvent(
                                    event="thinking",
                                    data={"thinking": block.thinking[:200]},
                                )
                            elif isinstance(block, ToolUseBlock):
                                short_name = block.name.split("__")[-1]
                                summary = ""
                                if short_name == "execute_command":
                                    summary = str(block.input.get("command") or "")
                                elif short_name == "get_preview_frame":
                                    t = block.input.get("time")
                                    if isinstance(t, (int, float)):
                                        summary = f"{t}s"
                                logger.info(
                                    f"[Agent] [{session_id[:8]}] 工具调用: {short_name} {summary}"
                                )
                                yield StreamEvent(
                                    event="tool_use",
                                    data={"tool": short_name, "summary": summary},
                                )
                    elif isinstance(msg, ResultMessage):
                        cost_usd = msg.total_cost_usd or 0.0
                        if (
                            state.interrupted
                            or (msg.stop_reason or "").lower() == "interrupted"
                            or "interrupt" in (msg.result or "").lower()
                        ):
                            interrupted = True
                        if msg.is_error and not interrupted:
                            logger.error(
                                f"[Agent] [{session_id[:8]}] 返回错误: subtype={msg.subtype}, result={msg.result}"
                            )
                            # 错误必须推给前端：否则本轮会静默结束（无回复也无提示）
                            detail = str(msg.result or msg.subtype or "未知错误").strip()
                            if len(detail) > 300:
                                detail = detail[:300] + "..."
                            yield StreamEvent(
                                event="error",
                                data={
                                    "error": f"Agent 执行出错: {detail}",
                                    "recoverable": True,
                                },
                            )
                        break  # 本轮结束

                state.turn_count += 1
                state.total_cost_usd += cost_usd
                state.last_activity = time.time()

                summary = format_change_summary(state.change_log)
                if summary:
                    yield StreamEvent(event="text", data={"text": summary})
                yield StreamEvent(
                    event="result",
                    data={
                        "cost_usd": cost_usd,
                        "turn_number": state.turn_count,
                        "max_turns_reached": state.turn_count >= config.MAX_TURNS_PER_SESSION,
                        "interrupted": interrupted,
                    },
                )

            except PendingTurnError as e:
                yield StreamEvent(
                    event="error", data={"error": str(e), "recoverable": True}
                )
            except (CLINotFoundError, CLIJSONDecodeError) as e:
                state.is_active = False
                yield StreamEvent(event="error", data={"error": f"{type(e).__name__}: {e}"})
            except ProcessError as e:
                logger.error(f"[Agent] [{session_id[:8]}] 进程异常退出: exit_code={e.exit_code}")
                state.is_active = False
                state.client = None
                yield StreamEvent(
                    event="error",
                    data={"error": "Agent 进程异常退出，请重试", "recoverable": True},
                )
            except CLIConnectionError as e:
                logger.error(f"[Agent] [{session_id[:8]}] 连接断开: {e}")
                state.is_active = False
                state.client = None
                yield StreamEvent(
                    event="error",
                    data={"error": "Agent 连接断开，请重试", "recoverable": True},
                )
            except Exception as e:
                logger.error(f"[Agent] [{session_id[:8]}] 未知异常: {type(e).__name__}: {e}")
                yield StreamEvent(event="error", data={"error": f"{type(e).__name__}: {e}"})

    # ------------------------------------------------------------------
    # 消息泵 / 残留清理（防止上一轮结果污染下一轮）
    # ------------------------------------------------------------------

    async def _persist_turn(self, session_id: str, text: str) -> None:
        """回合回复落库。由消息泵在 ResultMessage（或泵退出兜底）时调用：
        泵按设计在客户端断流后仍消费完整回合，因此断流回合的历史也不会丢。"""
        if not text:
            return
        try:
            await db.execute(
                "INSERT INTO agent_messages (session_id, role, content, created_at) "
                "VALUES ($1, 'assistant', $2, $3)",
                session_id,
                text,
                time.time(),
            )
            await db.execute(
                "UPDATE agent_sessions SET last_activity = $2 WHERE session_id = $1",
                session_id,
                time.time(),
            )
        except Exception as e:
            logger.warning(f"[Agent] [{session_id[:8]}] 回合落库失败: {e}")

    async def _message_pump(self, session_id: str) -> None:
        """常驻消费 SDK 消息流并写入会话队列（每个 session 唯一的消费者）。

        客户端断流后仍继续消费：本轮剩余消息会堆积在队列里，
        由下一轮开始前的 _discard_pending_messages 统一丢弃。
        同时负责回复文本落库：按与前端实时展示相同的边界分段——遇到工具调用/思考块
        就把之前的文字落成一条消息（前端在 tool_use/thinking 事件时同样切段），
        回合结束落最后一段，泵退出前兜底写入残稿，避免断流/异常回合丢失历史。
        """
        state = self._sessions.get(session_id)
        if not state or not state.client:
            return
        turn_text: list[str] = []
        saw_delta = False

        async def flush_segment() -> None:
            nonlocal turn_text
            text = "".join(turn_text)
            turn_text = []
            await self._persist_turn(session_id, text)

        try:
            async for msg in state.client.receive_messages():
                if isinstance(msg, SDKStreamEvent):
                    event = msg.event or {}
                    delta = event.get("delta") or {}
                    if event.get("type") == "content_block_start":
                        block_type = (event.get("content_block") or {}).get("type")
                        if block_type and block_type != "text":
                            await flush_segment()
                    elif event.get("type") == "content_block_delta":
                        if delta.get("type") == "text_delta":
                            text = delta.get("text") or ""
                            if text:
                                saw_delta = True
                                turn_text.append(text)
                        elif delta.get("type") == "thinking_delta":
                            saw_delta = True
                elif isinstance(msg, AssistantMessage):
                    for block in msg.content:
                        # 与 SSE 生成器同口径：有增量文本时跳过完整消息块，避免重复
                        if isinstance(block, TextBlock):
                            if not saw_delta:
                                turn_text.append(block.text)
                        elif isinstance(block, (ToolUseBlock, ThinkingBlock)):
                            await flush_segment()
                # 先入队再清 turn_open：保证残留清理看到 turn_open=False 时 Result 已在队列里
                await state.messages.put(msg)
                if isinstance(msg, ResultMessage):
                    state.turn_open = False
                    turn_text.append(format_change_summary(state.change_log))
                    await flush_segment()
                    saw_delta = False
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"[Agent] [{session_id[:8]}] 消息泵退出: {type(e).__name__}: {e}")
        finally:
            # 泵退出兜底：进程崩溃/会话关闭时写入残稿，保证已产生的回复不丢
            await flush_segment()
            state.pump_task = None
            state.turn_open = False
            try:
                state.messages.put_nowait(None)  # 唤醒等待中的消费者
            except Exception:
                pass

    async def _discard_pending_messages(self, state: _SessionState) -> int:
        """丢弃上一轮残留消息。

        - 上一轮已结束（turn_open=False）：清空队列里已到的残留即返回
        - 上一轮未结束（断流回合可能卡在长工具调用上、队列暂时为空）：主动 interrupt
          （用户已发新消息，旧轮次已无人接收），等到它的 ResultMessage 再返回，
          避免新一轮把旧轮次的 Result 当成自己的结果
        """
        dropped = 0
        if not state.turn_open:
            while True:
                try:
                    msg = state.messages.get_nowait()
                except asyncio.QueueEmpty:
                    return dropped
                dropped += 1
                if msg is None:
                    return dropped

        if state.client:
            try:
                await state.client.interrupt()
            except Exception:
                pass
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 20.0
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise PendingTurnError("上一轮操作仍未结束，本次消息未发送，请稍后重试并核对编辑器状态")
            try:
                msg = await asyncio.wait_for(state.messages.get(), timeout=remaining)
            except TimeoutError:
                continue
            dropped += 1
            if msg is None or isinstance(msg, ResultMessage):
                return dropped

    async def close_session(self, session_id: str) -> None:
        state = self._sessions.pop(session_id, None)
        if not state:
            return
        if state.pump_task:
            state.pump_task.cancel()
            try:
                await state.pump_task
            except (asyncio.CancelledError, Exception):
                pass
            state.pump_task = None
        if state.client:
            try:
                await state.client.disconnect()
            except Exception as e:
                logger.warning(f"[Agent] 断开 client 失败: {session_id[:8]}, {e}")

    async def interrupt_session(self, session_id: str) -> bool:
        """不获取 lock（send_message_stream 正持有），直接向 CLI 发 interrupt"""
        state = self._sessions.get(session_id)
        if not state or not state.is_active or not state.client:
            return False
        try:
            await state.client.interrupt()
            state.interrupted = True
            return True
        except Exception as e:
            logger.error(f"[Agent] [{session_id[:8]}] interrupt 失败: {e}")
            return False

    def get_session_info(self, session_id: str) -> SessionInfo | None:
        state = self._sessions.get(session_id)
        return state.to_info() if state else None

    async def close_all_sessions(self) -> None:
        for sid in list(self._sessions.keys()):
            await self.close_session(sid)

    async def cleanup_idle_sessions(self, max_idle_seconds: float) -> int:
        now = time.time()
        idle = [
            sid
            for sid, state in self._sessions.items()
            if state.is_active
            and not state.lock.locked()  # 正在进行一轮对话，不能清理
            and now - state.last_activity >= max_idle_seconds
        ]
        for sid in idle:
            logger.info(f"[Agent] 清理空闲 session: {sid[:8]}")
            await self.close_session(sid)
        return len(idle)


agent_service = AgentService()
