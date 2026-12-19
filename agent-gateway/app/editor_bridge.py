"""编辑器桥：浏览器 WS 连接注册表 + in-process MCP 工具

架构：
    Claude SDK 子进程 --(in-process MCP)--> 本模块 tool handler
        --> call_editor(session_id, ...) --(WS)--> 浏览器 BRIDGE_COMMANDS

WS 协议与 packages/mcp-server 保持一致（hello / request / response），
浏览器侧 bridge client 无需改协议，只换连接地址。
"""

import asyncio
import base64
import json
import logging
import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect
from claude_agent_sdk import create_sdk_mcp_server, tool

from . import audio_understand, auth, db, fx_catalog, fx_render, route_judge, visual_judge
# 注：fx_render 是内部渲染模块（HyperFrames 封装），agent 侧暴露的工具名为 add_media。

logger = logging.getLogger("agent-gateway.bridge")

DEFAULT_TIMEOUT_SECONDS = 120
# 与前端 preview.capture_sequence 的 MAX_SEQUENCE_FRAMES 保持一致。
# 拼图面积决定 image token 成本，超过 24 帧后成本增长快而"看结构"的收益很低。
MAX_SEQUENCE_FRAMES = 24
# supply_media_window 窗口时长硬上限（秒）。SKILL 指导 ≤1.5s 控制烘焙帧缓存内存，
# 硬上限只防 agent 误传整段素材；与前端 registry.ts 的 MAX_SUPPLY_WINDOW_SECONDS 一致。
MAX_SUPPLY_WINDOW_SECONDS = 5
# 音频默认 8 个样本，静音过滤后每 4 段合成一次模型请求；每个样本 ≤5 秒。
DEFAULT_AUDIO_SAMPLES = 8
MAX_AUDIO_SAMPLES = 24
AUDIO_BATCH_SIZE = 4
COMMAND_TIMEOUTS: dict[str, float] = {
    "subtitles.transcribe": 900,
    "media.import": 600,
    "fx.place": 600,
    "export.start": 1800,
    # voice-design + TTS 各上限 180s，另留浏览器处理余量
    "speech.generate": 480,
    # 在线配乐生成：WaveSpeed 轮询上限 900s，再加浏览器下载与入库
    "music.generate": 1200,
    # 在线音效生成：WaveSpeed 轮询上限 300s，再加浏览器下载与入库
    "sfx.generate": 480,
    # 批量抽帧逐帧离屏渲染，24 帧在复杂工程上可能超过默认 120s
    "preview.capture_sequence": 300,
    # 视频素材离线抽帧，长 GOP 的 4K 素材多次 seek 解码可能较慢
    "media.read": 300,
    # 每个音频样本独立范围解码，压缩源的 seek/解码可能较慢
    "media.read_audio": 300,
    # 浏览器转码窗口段 + 上传，4K 源解码转码较慢
    "media.supply_window": 300,
}

# session_id -> 浏览器编辑器 WS
_editor_sockets: dict[str, WebSocket] = {}
# session_id -> hello 信息（projectId / projectName）
_editor_info: dict[str, dict] = {}
_editor_locks: dict[str, asyncio.Lock] = {}
# request_id -> (future, timer, 下发请求的那条编辑器 WS)
_pending: dict[str, tuple[asyncio.Future, asyncio.TimerHandle, WebSocket]] = {}
_request_seq = 0


class EditorNotConnectedError(RuntimeError):
    pass


async def call_editor(
    session_id: str, command: str, args: dict | None = None, timeout: float | None = None
):
    """向指定 session 对应的浏览器编辑器下发命令并等待结果"""
    ws = _editor_sockets.get(session_id)
    if ws is None:
        raise EditorNotConnectedError(
            "编辑器页面未连接。请在浏览器中打开该项目的编辑器，并打开 AI 面板。"
        )
    info = dict(_editor_info.get(session_id) or {})
    if not info.get("ready"):
        raise RuntimeError("EDITOR_LOADING: 编辑器尚未就绪，请等待加载完成，不要重复插入元素")
    if command == "project.open" and (args or {}).get("projectId") != info.get("projectId"):
        raise RuntimeError("请在目标工程中打开新的 AI 会话，当前会话不能切换到其他工程")
    lock = _editor_locks.setdefault(session_id, asyncio.Lock())
    async with lock:
        current_info = _editor_info.get(session_id) or {}
        if _editor_sockets.get(session_id) is not ws or any(
            current_info.get(key) != info.get(key) for key in ("projectId", "projectRevision", "ready")
        ):
            raise EditorNotConnectedError("EDITOR_CONTEXT_CHANGED: 编辑器连接或工程已变化，请刷新状态")
        global _request_seq
        _request_seq += 1
        request_id = f"req-{_request_seq}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()

        def on_timeout() -> None:
            entry = _pending.pop(request_id, None)
            if entry and not entry[0].done():
                entry[0].set_exception(TimeoutError(f"编辑器命令超时: {command}"))

        timer = loop.call_later(
            timeout or COMMAND_TIMEOUTS.get(command, DEFAULT_TIMEOUT_SECONDS), on_timeout
        )
        _pending[request_id] = (fut, timer, ws)
        try:
            await ws.send_json({
                "type": "request", "id": request_id, "command": command, "args": args or {},
                "projectId": info["projectId"], "projectRevision": info["projectRevision"],
            })
            return await fut
        finally:
            timer.cancel()
            _pending.pop(request_id, None)


def _text(value) -> dict:
    return {
        "content": [
            {"type": "text", "text": json.dumps(value, ensure_ascii=False, indent=2)}
        ]
    }


def _error(message: str) -> dict:
    return {"content": [{"type": "text", "text": message}], "is_error": True}


# 采样意图预设：把"看结构 / 看细节 / 看运动"的帧数与范围规则从 prompt 收进代码，
# 模型只需声明目的，不再背 9~16 / 9~12 / 24 帧与 ±1s 这类数值。
# 显式 count/timestamps 始终优先于预设。
_SEQUENCE_PURPOSE_COUNTS = {"overview": 8, "detail": 12, "motion": 24}
_MOTION_HALF_WINDOW_SECONDS = 1.0


def _apply_sequence_purpose(args: dict, payload: dict) -> str | None:
    """把 purpose 预设落到 payload；返回错误文本或 None。"""
    purpose = args.get("purpose")
    if purpose is None:
        return None
    if purpose not in _SEQUENCE_PURPOSE_COUNTS:
        return (
            f"purpose 必须是 overview/detail/motion（收到 {purpose}）："
            "overview 看结构、detail 看细节、motion 看运动过程"
        )
    if args.get("timestamps"):
        return None
    if "count" not in payload:
        payload["count"] = _SEQUENCE_PURPOSE_COUNTS[purpose]
    if purpose == "motion":
        start, end = payload.get("start"), payload.get("end")
        if start is None or end is None:
            return "purpose=motion 需同时给 start/end 指定目标区间，会自动缩到区间中点 ±1s 并逐帧级采样"
        if end - start > 2 * _MOTION_HALF_WINDOW_SECONDS:
            mid = (start + end) / 2
            payload["start"] = max(0.0, mid - _MOTION_HALF_WINDOW_SECONDS)
            payload["end"] = mid + _MOTION_HALF_WINDOW_SECONDS
    return None


def _state_digest(state) -> dict | None:
    """命令失败时附带的最新状态摘要：只保留轨道与元素的 id/时间，供对齐失效引用。"""
    if not isinstance(state, dict):
        return None
    tracks: list[dict] = []

    def visit(node) -> None:
        if len(tracks) >= 20:
            return
        if isinstance(node, dict):
            elements = node.get("elements")
            if isinstance(elements, list) and "id" in node and "type" in node:
                tracks.append(
                    {
                        "trackId": node.get("id"),
                        "name": node.get("name"),
                        "type": node.get("type"),
                        "elements": [
                            {
                                k: element.get(k)
                                for k in (
                                    "id",
                                    "type",
                                    "name",
                                    "startTime",
                                    "duration",
                                )
                                if k in element
                            }
                            for element in elements
                            if isinstance(element, dict)
                        ],
                    }
                )
                return
            for value in node.values():
                visit(value)
        elif isinstance(node, list):
            for value in node:
                visit(value)

    visit(state.get("tracks"))
    return {"tracks": tracks}


_IMAGE_COMMAND_TOOLS = {
    "preview.capture": "get_preview_frame",
    "preview.capture_sequence": "get_preview_sequence",
    "media.read": "read_media",
    "media.read_audio": "understand_audio",
    "html.preview": "preview_html",
}


def _classify_command(command: str, args: dict) -> str:
    verb = command.split(".", 1)[-1]
    # 不改工程的浏览器侧动作：复制进剪贴板、触发浏览器下载。粘贴才产生新元素。
    if command in ("clipboard.copy", "media.download"):
        return "read"
    if command == "clipboard.paste":
        return "added"
    if command in _IMAGE_COMMAND_TOOLS or command == "subtitles.plan" or verb.startswith(("list", "get", "read", "describe")) or verb == "status":
        return "read"
    if command == "fx.place":
        return "added" if args.get("mode") == "overlay" else "modified"
    if command == "code_render.apply" and args.get("mode") == "generator":
        return "added"
    if verb.startswith(("remove", "delete")) or verb in ("clear",):
        return "removed"
    if verb.startswith(("add", "insert", "create", "import", "duplicate")):
        return "added"
    return "modified"


def _summarize_command_args(args: dict) -> str:
    """变更清单只需要有界摘要，不能把 HTML/代码/base64 再灌回模型上下文。"""

    def compact(value, depth=0):
        if isinstance(value, dict) and depth < 4:
            return {key: compact(item, depth + 1) for key, item in value.items()}
        if isinstance(value, list) and depth < 4:
            items = [compact(item, depth + 1) for item in value[:50]]
            if len(value) > 50:
                items.append(f"<省略 {len(value) - 50} 项>")
            return items
        if isinstance(value, str) and len(value) > 160:
            return f"<省略 {len(value)} 字符>"
        return value

    text = json.dumps(compact(args), ensure_ascii=False)
    return text if len(text) <= 2000 else text[:2000] + "…"


def _evict_oldest_unpinned(handles: dict, pinned: set, max_n: int) -> None:
    """FIFO 淘汰最旧的未固定句柄；全部固定时允许超限（参考图是评判循环的锚点，不可淘汰）"""
    while len(handles) > max_n:
        victim = next((h for h in handles if h not in pinned), None)
        if victim is None:
            return
        handles.pop(victim)


def format_change_summary(change_log: list[dict]) -> str:
    """由实际命令日志生成交付摘要；失败操作单独列出，不计入成功变更。"""
    labels = (("added", "新增"), ("modified", "修改"), ("removed", "删除"))
    parts = [
        f"{label} {sum(1 for entry in change_log if entry.get('ok') and entry.get('category') == key)} 项"
        for key, label in labels
        if any(entry.get("ok") and entry.get("category") == key for entry in change_log)
    ]
    failed = sum(1 for entry in change_log if not entry.get("ok"))
    if failed:
        parts.append(f"{failed} 项失败（需核对状态）")
    return "\n\n实际执行记录：" + "、".join(parts) + "。" if parts else ""


def build_editor_mcp_server(
    session_id: str,
    change_log: list[dict] | None = None,
    original_user_messages: list[str] | None = None,
):
    """为某个 session 构建 MCP server，闭包读取服务端维护的用户原文。"""

    # 图片句柄缓存：模型能"看"图但无法在工具参数里复述图片原文，
    # 故回传给模型的图片同时在此登记不透明句柄，judge_visual 等工具
    # 凭句柄取图，图片字节不再传输。
    image_handles: dict[str, tuple[str, str]] = {}  # handle -> (base64_data, mime)
    pinned_handles: set[str] = set()  # judge_visual 参考图句柄，不参与 FIFO 淘汰
    MAX_IMAGE_HANDLES = 20
    # 本轮编辑器命令日志：最终回复由 gateway 自动附加摘要，不依赖模型主动核对。
    if change_log is None:
        change_log = []

    def _register_image(base64_data: str, mime: str) -> str:
        handle = f"img-{uuid4().hex}"
        image_handles[handle] = (base64_data, mime)
        # 新句柄一并保护：否则存量全是固定参考图时，新图会被立即淘汰
        _evict_oldest_unpinned(
            image_handles, pinned_handles | {handle}, MAX_IMAGE_HANDLES
        )
        return handle

    def _image_content(result: dict):
        """把单图/多图编辑器结果统一成 MCP 图片块与无 Base64 的元数据。"""
        raw_images = (result or {}).get("images")
        if not isinstance(raw_images, list):
            raw_images = [result] if (result or {}).get("dataUrl") else []
        handles, image_meta, blocks = [], [], []
        for image in raw_images:
            if not isinstance(image, dict):
                raise ValueError("编辑器返回了无效图片")
            data_url = image.get("dataUrl", "")
            if not isinstance(data_url, str) or not data_url:
                raise ValueError("编辑器返回的图片缺少 dataUrl")
            base64_data = data_url.split(",", 1)[-1] if "," in data_url else data_url
            mime = "image/png"
            if data_url.startswith("data:") and ";" in data_url:
                mime = data_url[5 : data_url.index(";")]
            handle = _register_image(base64_data, mime)
            handles.append(handle)
            image_meta.append({
                **{
                    key: image[key]
                    for key in ("width", "height", "frames")
                    if key in image
                },
                "imageHandle": handle,
            })
            blocks.append({"type": "image", "data": base64_data, "mimeType": mime})
        return handles, image_meta, blocks

    async def run(command: str, args: dict | None = None) -> dict:
        try:
            return _text(await call_editor(session_id, command, args))
        except Exception as e:
            return _error(str(e))

    @tool(
        "list_commands",
        "列出 execute_command 可用的全部编辑器命令及参数提示。所有时间值单位是秒。",
        {},
    )
    async def list_commands(args):
        return await run("commands.list")

    @tool(
        "get_editor_state",
        '获取当前编辑器状态：项目设置、场景、轨道与元素（时间单位为秒）、选中情况、播放头位置、撤销/重做可用性、素材列表。trackOrder 按界面显示顺序列出全部轨道（row 0 = 时间线界面最上面一行）；上方轨道渲染时压在下方轨道之上，effect 轨道只作用于其下方画面。用户说"第一条/最上面/最下面那条轨道"或"第几层"时，按 trackOrder 解析，不按 main/overlay/audio 的分组顺序猜。',
        {},
    )
    async def get_editor_state(args):
        return await run("state.get")

    @tool(
        "execute_command",
        '在打开的 OpenCut 编辑器中执行一条编辑器命令。所有编辑器操作（timeline.*、keyframes.*、effects.*、masks.*、media.*、selection.*、scenes.* 等）都是本工具的子命令——顶层工具只有工具列表里列出的那些，不要猜测未列出的顶层工具名（如 masks.list 必须走本工具）。用 list_commands 发现可用命令。所有时间参数单位是秒（时间线绝对时间）。每条命令都走编辑器的命令系统，修改实时应用到预览且可撤销。接受 "elements" 数组的命令可在用户明确要求实时选区时传字符串 "$selection" 作用于当前选中（无选中时失败）；E 编号引用必须改用快照中的 trackId+elementId，不得使用 "$selection"。',
        {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "命令名，如 timeline.split_elements",
                },
                "args": {
                    "type": "object",
                    "description": "命令参数；参数提示见 list_commands",
                },
            },
            "required": ["command"],
        },
    )
    async def execute_command(args):
        command = args.get("command")
        if not isinstance(command, str) or not command:
            return _error("缺少必填参数: command")
        image_tool = _IMAGE_COMMAND_TOOLS.get(command)
        if image_tool:
            return _error(f"{command} 请使用专用工具 {image_tool}，以返回图片及图片句柄，而不是 base64 文本")
        cmd_args = args.get("args")
        if not isinstance(cmd_args, dict):
            cmd_args = {}
        args_summary = _summarize_command_args(cmd_args)
        try:
            result = await call_editor(session_id, command, cmd_args)
        except Exception as e:
            # 失败即附最新状态摘要，调用方无需凭旧状态猜测有效引用。
            entry = {
                "command": command,
                "args": args_summary,
                "ok": False,
                "error": str(e),
            }
            change_log.append(entry)
            digest = None
            try:
                digest = _state_digest(await call_editor(session_id, "state.get"))
            except Exception:
                digest = None
            return _error(
                json.dumps(
                    {"error": str(e), "command": command, "stateDigest": digest},
                    ensure_ascii=False,
                )
            )
        category = _classify_command(command, cmd_args)
        if category != "read":
            change_log.append(
                {
                    "command": command,
                    "args": args_summary,
                    "ok": True,
                    "category": category,
                }
            )
        return _text(result)

    @tool(
        "get_preview_frame",
        "截取当前预览画面的一帧，返回降采样图（长边 1280）。可选传 time（秒）渲染指定时刻而不是当前播放头位置。用于修改后的视觉核验。要看清细节（小图标、文字、用户框选的区域）时传 rect——0~1 画布比例矩形，如 marks.get 的 canvasRects 条目——输出改为按该区域原生分辨率裁剪，不再降采样。目标是区域内的小子元素（图标、星形、徽标、小字）时，先截整个区域，再把 rect 收紧到该元素本身让它充满画面——只有几十原生像素宽的子元素在更大的裁剪图里无法辨认形状；禁止对着模糊亮点猜形状。",
        {
            "type": "object",
            "properties": {
                "time": {
                    "type": "number",
                    "description": "时间（秒）；缺省取当前播放头",
                },
                "rect": {
                    "type": "object",
                    "description": "可选 {left, top, right, bottom}，0~1 画布比例（与 marks.get canvasRects 同一坐标系）；把截图裁剪到该区域并按原生分辨率输出",
                },
            },
        },
    )
    async def get_preview_frame(args):
        payload = {}
        if isinstance(args.get("time"), (int, float)):
            payload["time"] = args["time"]
        rect = args.get("rect")
        if isinstance(rect, dict):
            cleaned = {
                k: rect[k]
                for k in ("left", "top", "right", "bottom")
                if isinstance(rect.get(k), (int, float)) and not isinstance(rect.get(k), bool)
            }
            if len(cleaned) != 4:
                return _error(
                    "rect 需要 left/top/right/bottom 四个数值（0~1 画布比例）"
                )
            payload["rect"] = cleaned
        try:
            result = await call_editor(session_id, "preview.capture", payload)
        except Exception as e:
            return _error(str(e))
        data_url = (result or {}).get("dataUrl", "")
        base64_data = data_url.split(",", 1)[-1] if "," in data_url else data_url
        mime = "image/png"
        if data_url.startswith("data:") and ";" in data_url:
            mime = data_url[5 : data_url.index(";")]
        meta = {
            k: result[k]
            for k in ("width", "height", "time", "rect", "warning", "missingMedia")
            if k in (result or {})
        }
        meta["imageHandle"] = _register_image(base64_data, mime)
        return {
            "content": [
                {"type": "text", "text": json.dumps(meta, ensure_ascii=False)},
                {"type": "image", "data": base64_data, "mimeType": mime},
            ]
        }

    @tool(
        "get_preview_sequence",
        "一次调用在一个时间范围内抽样多帧，去重后按每 4 帧返回一张 2×2 拼图，每帧标注时间点。"
        "默认 8 帧返回 2 张图，单格默认 480px，整张长边不超过 2048px；12/24 帧返回 3/6 张。"
        "静态段落会压缩，实际图片数随保留帧数减少。用于理解结构与运动；小字和细节改用 get_preview_frame。"
        "长素材按 (end - start) / count 控制采样间隔，并向用户说明采样有多稀疏。",
        {
            "type": "object",
            "properties": {
                "start": {
                    "type": "number",
                    "description": "范围起点（秒，默认 0）",
                },
                "end": {
                    "type": "number",
                    "description": "范围终点（秒，默认项目时长）",
                },
                "purpose": {
                    "type": "string",
                    "enum": ["overview", "detail", "motion"],
                    "description": "采样意图预设，免去手算帧数：overview 看结构（8 帧）、detail 看细节（12 帧）、motion 看运动过程（24 帧，并把 start/end 缩到区间中点 ±1s，需显式给目标区间）。显式 count/timestamps 优先于预设。",
                },
                "count": {
                    "type": "number",
                    "description": "去重前抽样帧数（默认 8）。必须在 1~24 之间——超限会被拒绝而非截断；要更细就缩小 start/end 而不是加 count。",
                },
                "timestamps": {
                    "type": "array",
                    "items": {"type": "number"},
                    "description": "显式指定抽样时间点（秒，最多 24 个）；传入后覆盖 start/end/count",
                },
                "dedupe": {
                    "type": "boolean",
                    "description": "丢弃近同帧（默认 true）；需保留全部采样帧时设为 false",
                },
                "cellWidth": {
                    "type": "number",
                    "description": "拼图每格像素宽，默认 480，允许 120~640（超出拒绝而非截断）。像素级细节请改用 get_preview_frame 加 rect。",
                },
            },
        },
    )
    async def get_preview_sequence(args):
        payload = {}
        for key in ("start", "end"):
            value = args.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                payload[key] = value
        purpose_error = _apply_sequence_purpose(args, payload)
        if purpose_error:
            return _error(purpose_error)
        dedupe = args.get("dedupe")
        if isinstance(dedupe, bool):
            payload["dedupe"] = dedupe
        cell_width = args.get("cellWidth")
        if isinstance(cell_width, (int, float)) and not isinstance(cell_width, bool):
            if cell_width < 120 or cell_width > 640:
                return _error(
                    f"cellWidth 必须在 120~640 之间（收到 {cell_width}）。"
                    "像素级细节请改用 get_preview_frame 加 rect。"
                )
            payload["cellWidth"] = cell_width
        count = args.get("count")
        if isinstance(count, (int, float)) and not isinstance(count, bool):
            if count < 1 or count > MAX_SEQUENCE_FRAMES:
                return _error(
                    f"count 必须在 1~{MAX_SEQUENCE_FRAMES} 之间（收到 {count}）。"
                    "要更细就缩小 start/end，而不是加 count。"
                )
            payload["count"] = count
        stamps = args.get("timestamps")
        if isinstance(stamps, list) and stamps:
            cleaned = [
                t
                for t in stamps
                if isinstance(t, (int, float)) and not isinstance(t, bool)
            ]
            if len(cleaned) > MAX_SEQUENCE_FRAMES:
                return _error(
                    f"timestamps 最多 {MAX_SEQUENCE_FRAMES} 个（收到 {len(cleaned)} 个）。"
                )
            payload["timestamps"] = cleaned
        try:
            result = await call_editor(
                session_id, "preview.capture_sequence", payload
            )
        except Exception as e:
            return _error(str(e))
        meta = {
            k: result[k]
            for k in ("width", "height", "sampled", "kept", "dropped", "frames", "warning", "missingMedia")
            if k in (result or {})
        }
        try:
            handles, image_meta, blocks = _image_content(result)
        except Exception as e:
            return _error(str(e))
        if not handles:
            return _error("编辑器未返回抽帧图片")
        meta["imageHandles"] = handles
        meta["images"] = image_meta
        if len(handles) == 1:
            meta["imageHandle"] = handles[0]
        return {
            "content": [
                {"type": "text", "text": json.dumps(meta, ensure_ascii=False)},
                *blocks,
            ]
        }

    @tool(
        "read_media",
        "按素材 id 读取已导入素材的视觉内容——不碰时间线。图片返回图片本身；"
        "视频默认抽 8 帧，去重后按每 4 帧返回一张 2×2 拼图，单格默认 480px、长边不超过 2048px；"
        "要更细就缩小 start/end 或用 timestamps。fullResolution=true 且 timestamps 恰好一个时间点时，"
        "返回素材原生分辨率单帧（可能很大，仅用于小字/UI/关键物体核对）。音频只返回元数据。"
        "素材 id 来自 media.list、get_editor_state 的 mediaAssets 或用户引用列表。"
        "查看素材库素材一律用本工具——绝不为了看一眼就把它插上时间线。",
        {
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "description": "素材 id",
                },
                "start": {
                    "type": "number",
                    "description": "仅视频：范围起点（秒，默认 0）",
                },
                "end": {
                    "type": "number",
                    "description": "仅视频：范围终点（秒，默认素材时长）",
                },
                "purpose": {
                    "type": "string",
                    "enum": ["overview", "detail", "motion"],
                    "description": "仅视频：采样意图预设，overview 看结构（8 帧）、detail 看细节（12 帧）、motion 看运动过程（24 帧并缩到区间中点 ±1s，需显式给 start/end）。显式 count/timestamps 优先。",
                },
                "count": {
                    "type": "number",
                    "description": "仅视频：去重前抽样帧数（默认 8，最多 24——超限拒绝）",
                },
                "timestamps": {
                    "type": "array",
                    "items": {"type": "number"},
                    "description": "仅视频：显式指定抽样时间点（秒，最多 24 个）；传入后覆盖 start/end/count",
                },
                "dedupe": {
                    "type": "boolean",
                    "description": "仅视频：丢弃近同帧（默认 true）",
                },
                "cellWidth": {
                    "type": "number",
                    "description": "仅视频：拼图每格像素宽，默认 480，允许 120~640（超出拒绝）",
                },
                "fullResolution": {
                    "type": "boolean",
                    "description": "仅视频：true 时要求 timestamps 恰好一个时间点，返回原生分辨率单帧",
                },
            },
            "required": ["id"],
        },
    )
    async def read_media(args):
        asset_id = args.get("id")
        if not isinstance(asset_id, str) or not asset_id:
            return _error("缺少必填参数: id")
        payload = {"id": asset_id}
        for key in ("start", "end"):
            value = args.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                payload[key] = value
        purpose_error = _apply_sequence_purpose(args, payload)
        if purpose_error:
            return _error(purpose_error)
        count = args.get("count")
        if isinstance(count, (int, float)) and not isinstance(count, bool):
            if count < 1 or count > MAX_SEQUENCE_FRAMES:
                return _error(
                    f"count 必须在 1~{MAX_SEQUENCE_FRAMES} 之间（收到 {count}）"
                )
            payload["count"] = count
        stamps = args.get("timestamps")
        if isinstance(stamps, list) and stamps:
            cleaned = [
                t
                for t in stamps
                if isinstance(t, (int, float)) and not isinstance(t, bool)
            ]
            if len(cleaned) > MAX_SEQUENCE_FRAMES:
                return _error(
                    f"timestamps 最多 {MAX_SEQUENCE_FRAMES} 个（收到 {len(cleaned)} 个）。"
                )
            payload["timestamps"] = cleaned
        dedupe = args.get("dedupe")
        if isinstance(dedupe, bool):
            payload["dedupe"] = dedupe
        cell_width = args.get("cellWidth")
        if isinstance(cell_width, (int, float)) and not isinstance(cell_width, bool):
            if cell_width < 120 or cell_width > 640:
                return _error(
                    f"cellWidth 必须在 120~640 之间（收到 {cell_width}）"
                )
            payload["cellWidth"] = cell_width
        full_resolution = args.get("fullResolution")
        if full_resolution is not None:
            if not isinstance(full_resolution, bool):
                return _error("fullResolution 必须是布尔值")
            payload["fullResolution"] = full_resolution
        try:
            result = await call_editor(session_id, "media.read", payload)
        except Exception as e:
            return _error(str(e))
        meta = {
            k: result[k]
            for k in (
                "id",
                "name",
                "type",
                "duration",
                "hasAudio",
                "width",
                "height",
                "sampled",
                "kept",
                "dropped",
                "frames",
                "note",
            )
            if k in (result or {})
        }
        try:
            handles, image_meta, blocks = _image_content(result)
        except Exception as e:
            return _error(str(e))
        if not handles:
            return _text(meta)
        meta["imageHandles"] = handles
        meta["images"] = image_meta
        if len(handles) == 1:
            meta["imageHandle"] = handles[0]
        return {
            "content": [
                {"type": "text", "text": json.dumps(meta, ensure_ascii=False)},
                *blocks,
            ]
        }

    @tool(
        "understand_audio",
        "像视频抽帧一样理解音频素材或视频音轨，不修改时间线。每个音频样本最长 5 秒，"
        "默认均匀抽 8 个窗口（最多 24 个）；短范围连续覆盖，长范围只抽样，绝不整段解码或全量送模。"
        "静音样本跳过，其余样本按每 4 段合成一次 Qwen3.8-Omni 多音频请求，模型逐段回答。"
        "返回 coverage、samples、batches 及样本的 batch 编号；默认 8 段全有声时只需 2 次模型调用。"
        "coverage=sampled 时不能把样本结论当作全量结论；样本不足以回答就缩小 start/end 或提高 count 继续细化。"
        "语音原文、说话人与语气、音乐、音效、环境声都可询问；question 写用户真正关心的问题。"
        "素材 id 来自 media.list、get_editor_state 或用户引用列表。",
        {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "音频或视频素材 id"},
                "start": {"type": "number", "description": "素材自身时间轴起点（秒，默认 0）"},
                "end": {"type": "number", "description": "素材自身时间轴终点（秒，默认素材时长）"},
                "count": {
                    "type": "number",
                    "description": "采样窗口数（默认 8，最多 24）；每个窗口最长 5 秒",
                },
                "question": {
                    "type": "string",
                    "description": "可选关注点，例如转写语音、识别音效或判断音乐情绪",
                },
            },
            "required": ["id"],
        },
    )
    async def understand_audio(args):
        asset_id = args.get("id")
        if not isinstance(asset_id, str) or not asset_id:
            return _error("缺少必填参数: id")
        question = args.get("question", "")
        if not isinstance(question, str):
            return _error("question 必须是字符串")
        payload = {"id": asset_id}
        for key in ("start", "end"):
            value = args.get(key)
            if value is None:
                continue
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                return _error(f"{key} 必须是数字")
            payload[key] = value
        if payload.get("start", 0) < 0:
            return _error("start 不能小于 0")
        if "end" in payload and payload["end"] <= payload.get("start", 0):
            return _error("end 必须大于 start")
        count = args.get("count", DEFAULT_AUDIO_SAMPLES)
        if (
            not isinstance(count, int)
            or isinstance(count, bool)
            or count < 1
            or count > MAX_AUDIO_SAMPLES
        ):
            return _error(f"count 必须是 1~{MAX_AUDIO_SAMPLES} 的整数")
        payload["count"] = count

        try:
            plan = await call_editor(session_id, "media.read_audio", payload)
        except Exception as e:
            return _error(f"音频采样规划失败: {e}")
        windows = (plan or {}).get("windows")
        if not isinstance(windows, list) or not windows:
            return _error("编辑器未返回有效的音频采样窗口")
        base = {
            "id": plan.get("id", asset_id),
            "name": plan.get("name"),
            "type": plan.get("type"),
            "range": plan.get("range"),
            "coverage": plan.get("coverage"),
            "sampled": len(windows),
        }

        samples = []
        audible = []
        for index, window in enumerate(windows):
            try:
                if not isinstance(window, dict):
                    raise ValueError("无效采样窗口")
                audio = await call_editor(
                    session_id, "media.read_audio", {**payload, "sampleIndex": index}
                )
                sample = {"index": index, "window": window}
                if (audio or {}).get("status") == "silent":
                    samples.append({**sample, "status": "silent"})
                    continue
                segment = (audio or {}).get("segment")
                if not isinstance(segment, dict):
                    raise ValueError("编辑器未返回有效音频段")
                start, end = float(segment["start"]), float(segment["end"])
                data_url = (audio or {}).get("dataUrl", "")
                if not isinstance(data_url, str) or not data_url.startswith("data:audio/wav;base64,"):
                    raise ValueError("编辑器未返回 WAV 音频")
                samples.append({**sample, "status": "ok", "start": start, "end": end})
                audible.append({
                    "index": index, "start": start, "end": end, "audio_data": data_url,
                })
            except Exception as e:
                return _error(f"第 {index + 1} 个音频样本读取失败: {type(e).__name__}: {e}")

        batches = []
        for batch_index, offset in enumerate(range(0, len(audible), AUDIO_BATCH_SIZE)):
            clips = audible[offset : offset + AUDIO_BATCH_SIZE]
            try:
                text = await audio_understand.understand(clips=clips, question=question)
            except Exception as e:
                return _error(f"第 {batch_index + 1} 批音频理解失败: {type(e).__name__}: {e}")
            batches.append({
                "index": batch_index,
                "sampleIndices": [clip["index"] for clip in clips],
                "text": text,
            })
            for clip in clips:
                samples[clip["index"]]["batch"] = batch_index

        result = {
            **base,
            "status": "ok",
            "understood": len(audible),
            "skippedSilent": len(windows) - len(audible),
            "modelCalls": len(batches),
            "samples": samples,
            "batches": batches,
        }
        notes = []
        if not audible:
            notes.append("采样窗口均未检测到有效声音")
        if base["coverage"] == "sampled":
            notes.append("本次为均匀抽样，未覆盖样本间隔；不足时缩小 start/end 或提高 count")
        if notes:
            result["note"] = "；".join(notes)
        return _text(result)

    @tool(
        "supply_media_window",
        "把视频素材的一个时间窗口（在编辑器浏览器内）转码成小 WebM 上传到 gateway，"
        "返回当前会话的 mediaHandle，原样用作 add_media HTML 的 video/audio src。"
        "mediaAssets 的 blob URL 无法在渲染机访问，必须走本工具。窗口已预先切好，"
        "不需要 #t= 片段；它恰好播放请求的窗口。start/end 用素材"
        "自身时间轴的秒数（从时间线坐标经元素的 timeRange + 素材源偏移换算）。窗口保持 "
        "≤1.5s（转场的前后两半各一段），以限制烘焙 HTML 的帧缓存内存。音频看返回的 "
        "hasAudio：true 表示窗口段带原音轨（Opus），烘焙片段要嵌回原位替换时间线区段时，"
        "HTML 里 <video> 保持 muted、另加一个同 src 的 <audio data-start data-duration> "
        "接上原声；false 表示源素材无声，不要加 <audio>（渲染机会拒收无音轨的 audio）。"
        "产物必须嵌回原轨道原位，不要放到叠加轨道遮盖。",
        {
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "description": "视频素材 id（来自 media.list / get_editor_state 的 mediaAssets）",
                },
                "start": {
                    "type": "number",
                    "description": "窗口起点（秒，素材自身时间轴）",
                },
                "end": {
                    "type": "number",
                    "description": "窗口终点（秒）；必须大于 start",
                },
                "maxWidth": {
                    "type": "number",
                    "description": "输出宽度上限（像素，默认 1280，允许 320~1920）",
                },
            },
            "required": ["id", "start", "end"],
        },
    )
    async def supply_media_window(args):
        asset_id = args.get("id")
        if not isinstance(asset_id, str) or not asset_id:
            return _error("缺少必填参数: id")
        payload = {"id": asset_id, "sessionId": session_id}
        for key in ("start", "end"):
            value = args.get(key)
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                return _error(f"缺少必填参数: {key}")
            payload[key] = value
        if not payload["end"] > payload["start"]:
            return _error("end 必须大于 start")
        if payload["end"] - payload["start"] > MAX_SUPPLY_WINDOW_SECONDS:
            return _error(
                f"窗口过长（上限 {MAX_SUPPLY_WINDOW_SECONDS}s）；"
                "转场每半段保持 ≤1.5s"
            )
        max_width = args.get("maxWidth")
        if isinstance(max_width, (int, float)) and not isinstance(max_width, bool):
            if max_width < 320 or max_width > 1920:
                return _error(f"maxWidth 必须在 320~1920 之间（收到 {max_width}）")
            payload["maxWidth"] = max_width
        try:
            result = await call_editor(session_id, "media.supply_window", payload)
        except Exception as e:
            return _error(str(e))
        return _text(
            {
                k: (result or {}).get(k)
                for k in ("id", "mediaHandle", "duration", "width", "uploadedBytes", "hasAudio")
            }
        )

    @tool(
        "preview_html",
        "用编辑器自身 HTML 引擎离屏预览（不修改时间线/素材库）。活 HTML 交付前用本工具"
        "验收，静态裁剪、CSS/GSAP 动画与最终交付一致；不要用 add_media 的 Chrome 截图替代。"
        "timestamps 为源局部秒，默认 [0]，最多 4 个。返回图片句柄供 judge_visual；落位后仍需"
        "get_preview_frame 检查最终合成图。",
        {
            "type": "object",
            "properties": {
                "html": {"type": "string"},
                "params": {"type": "object"},
                "timestamps": {"type": "array", "items": {"type": "number"}, "minItems": 1, "maxItems": 4},
            },
            "required": ["html"],
        },
    )
    async def preview_html_tool(args):
        html = args.get("html")
        if not isinstance(html, str) or not html.strip():
            return _error("缺少必填参数: html")
        try:
            result = await call_editor(session_id, "html.preview", args)
        except Exception as e:
            return _error(str(e))
        images, frames = [], []
        for frame in (result or {}).get("frames", []):
            data_url = frame.get("dataUrl", "")
            if not data_url.startswith("data:image/") or "," not in data_url:
                return _error("HTML 预览没有返回有效图片")
            mime = data_url[5:data_url.index(";")]
            data = data_url.split(",", 1)[1]
            images.append({"type": "image", "data": data, "mimeType": mime})
            frames.append({**{key: value for key, value in frame.items() if key != "dataUrl"},
                           "imageHandle": _register_image(data, mime)})
        if not images:
            return _error("HTML 预览没有返回可验收图片")
        meta = {key: value for key, value in result.items() if key != "frames"}
        meta["frames"] = frames
        meta["imageHandles"] = [frame["imageHandle"] for frame in frames]
        return {"content": [{"type": "text", "text": json.dumps(meta, ensure_ascii=False)}, *images]}

    # ------------------------------------------------------------------
    # add_media：独立渲染素材工具，与 add_html 平级。add_html 产活特效元素
    # （文字可编辑、DOM/CSS/GSAP 动画），add_media 产固定像素素材（透明 WebM 视频 /
    # PNG 图片），供 Canvas/WebGL/shader/粒子等 DOM 序列化承载不了的视觉。
    # 迭代统一走 frames/image（headless 秒级回图、注册 imageHandle 供评委对比），
    # 达标后再 video 正式渲染（1~3 分钟）。内部渲染引擎为 fx_render（HyperFrames）。
    # ------------------------------------------------------------------
    @tool(
        "add_media",
        "把自包含 HTML 烘焙成固定素材（HyperFrames）：透明 VP9-alpha WebM 或 PNG。"
        "仅用于实时后端能力不足、实测性能不足或用户明确要求固定素材；Canvas2D 像素合成"
        "与 A/B 转场优先 code_render。活 HTML 必须用 preview_html 在编辑器引擎预览。"
        "固定素材先 format:'frames'/'image' 验收，再 format:'video' 渲染，通过 fx.place 落位"
        "（落位后素材进入素材库，可导出、跨项目导入）。"
        "root 带 data-width/data-height，固定素材按项目画布尺寸设计；data-duration 默认 5 秒，"
        "data-fps 为项目帧率（1~60）。缺少 HyperFrames root 契约属性时自动补齐。"
        "CSS 动画有限循环、fill-mode:both；GSAP 为 paused timeline，注册 window.__timelines[\"main\"]。"
        "frames 最多 12 个时间点（不含结束点），超过 4 帧返回联系表；image 取 t=0。"
        "真实画面先 supply_media_window 得 mediaHandle，原样用作 video/audio src，本机会话隔离解析。"
        "媒体播放由框架托管；video muted，需要原声时另放同 src 的 audio（仅 hasAudio=true）。"
        "烘焙真实画面必须 fx.place mode:'replace' 替换原区段，不能叠加遮盖。",
        {
            "type": "object",
            "properties": {
                "html": {
                    "type": "string",
                    "description": "完整自包含 HTML 文档；root 带 data-width/data-height；契约属性自动补齐",
                },
                "format": {
                    "type": "string",
                    "enum": ["video", "image", "frames"],
                    "description": '"video"：最终动画素材（带 alpha 的透明 WebM）；"image"：静态透明 PNG 素材；"frames"：迭代用关键帧预览（先用它，再 "video"）。默认 "video"。',
                },
                "timestamps": {
                    "type": "array",
                    "items": {"type": "number"},
                    "description": '仅 format "frames"：抽帧时间点（秒，0..data-duration 内，最多 12 个）。默认时长的 0.2/0.5/0.8 处。传 1~4 个逐帧看细节；传 6~12 个得一张呈现运动过程的联系表。',
                },
            },
            "required": ["html"],
        },
    )
    async def add_media_tool(args):
        html = args.get("html")
        if not isinstance(html, str) or not html.strip():
            return _error("缺少必填参数: html")
        format = args.get("format", "video")
        try:
            result = await fx_render.render_fx(
                session_id, html, format=format, timestamps=args.get("timestamps")
            )
        except fx_render.FxRenderError as e:
            return _error(str(e))
        except Exception as e:
            return _error(f"渲染异常: {type(e).__name__}: {e}")

        def _attach_previews(paths):
            images, handles = [], []
            for p in paths:
                try:
                    png = Path(p).read_bytes()
                except OSError as e:
                    logger.warning(f"读取特效预览失败: {e}")
                    continue
                b64 = base64.b64encode(png).decode("ascii")
                handles.append(_register_image(b64, "image/png"))
                images.append({"type": "image", "data": b64, "mimeType": "image/png"})
            return images, handles

        if result["kind"] == "frames":
            images, handles = _attach_previews(result.get("previewPaths") or [])
            if not images:
                return _error("渲染没有生成可读取的预览图，无法进行视觉验收，请重试或核对渲染错误")
            payload = {
                "jobId": result["jobId"],
                "kind": "frames",
                "width": result["width"],
                "height": result["height"],
                "durationSeconds": result["durationSeconds"],
                "imageHandles": handles,
                "next": (
                    "附带图片是本次渲染在多个时间点的关键帧（按时间顺序排列；帧数多于 4 时"
                    "拼成一张联系表，每格上方标注时间点），不是参考图；已登记 imageHandle，"
                    "可直接传 judge_visual 的 imageHandles 与参考图对比。"
                    "与目标不一致就改 HTML 后仍以 format:'frames' 继续迭代。"
                    "这是烘焙引擎预览，不能代替活 HTML 验收；活 HTML 用 preview_html，"
                    "实时 code_render 用 get_preview_frame/get_preview_sequence。"
                    "固定素材通过后 format:'video' 出片，再用 fx.place 落位。"
                ),
            }
            return {
                "content": [
                    {"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)},
                    *images,
                ]
            }
        url = f"/api/agent/sessions/{session_id}/fx/{result['jobId']}/{result['fileName']}"
        next_steps = (
            "执行 fx.place 一次完成导入和落位（参数 url、name、startTime、duration、mode）。"
            "透明叠加用 mode:'overlay'；烘焙真实画面用 mode:'replace'，同时传原元素的 "
            "elements:[{trackId,elementId}]，精确替换原区段，不改邻居时间。"
            "导入的素材会出现在素材库，可导出、跨项目导入复用。"
            "活 HTML 必须用 preview_html 在编辑器引擎中验收，不能凭本工具预览交付。"
        )
        payload = {
            "jobId": result["jobId"],
            "kind": result["kind"],
            "url": url,
            "fileName": result["fileName"],
            "width": result["width"],
            "height": result["height"],
            "durationSeconds": result["durationSeconds"],
            "next": next_steps,
        }
        if result["kind"] == "image":
            images, handles = _attach_previews(
                [result["previewPath"]] if result.get("previewPath") else []
            )
            if images:
                payload["imageHandles"] = handles
                payload["preview"] = (
                    "附带图片就是本次渲染结果（透明区域显示为浅色棋盘格），不是参考图；"
                    "已登记 imageHandle，可直接传 judge_visual 与参考图对比。"
                    "与目标不一致就改 HTML 重新渲染；一致后再执行上面的 next 步骤。"
                )
                return {
                    "content": [
                        {"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)},
                        *images,
                    ]
                }
        return _text(payload)

    @tool(
        "fx_components",
        "搜索并取用现成 HTML 特效组件（236 个自包含 HTML+CSS+JS 片段，带变量声明："
        "图表、故障、胶片颗粒、扫光、confetti、终端/代码窗口、徽标、跑马灯……）。"
        "手写任何点名视觉之前先按关键词搜索——命中就按名取片段、揉进你正在写的 HTML，"
        "不从零造。timeline.add_html 与 add_media 均适用（合并后仍是一份自包含文档）。"
        "变量值直接写死在 markup 里；文本类变量在用户需要继续编辑时映射成 data-param 槽位；"
        "片段里的动画由你自行接入 window.__timelines[\"main\"] 契约。传 query 搜索"
        "（返回带元数据的排序候选）或传 name 取片段完整原文。",
        {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "搜索关键词（匹配 name/tags/title/description；库内元数据为英文，用英文词命中率更高），空格分隔",
                },
                "name": {
                    "type": "string",
                    "description": "组件精确名称，取片段完整原文",
                },
            },
        },
    )
    async def fx_components_tool(args):
        name = args.get("name")
        if isinstance(name, str) and name.strip():
            item = fx_catalog.get(name.strip())
            if item is None:
                return _error(f"未找到组件 {name!r}，先用 query 搜索确认名称")
            return _text(item)
        query = args.get("query")
        if isinstance(query, str) and query.strip():
            matches = fx_catalog.search(query.strip())
            if not matches:
                return _text({"matches": [], "note": "无命中，换个关键词或手写"})
            return _text({"matches": matches})
        return _error("需要 query（搜索）或 name（取片段原文）之一")

    @tool(
        "judge_route",
        "独立选型裁判：自定义视觉或转场实施前，由裁判依据 gateway 提供的真实用户原文独立选择"
        "实现路径并给出理由；主 agent 不先拟选路径，也不要求把各路线都试做一遍。"
        "requirement 只写补充技术事实、工具约束与关注点，不得新增或改写用户目标，不写预选路径。"
        "返回 path 为 builtin/html/code_render/mask/add_media/mixed。按裁判选择的路径实施；"
        "若工具或编辑器状态提供新的约束，把新事实补充进 requirement 后重新选型。"
        "裁判不评估最终画面，视觉验收仍使用 judge_visual。",
        {
            "type": "object",
            "properties": {
                "requirement": {
                    "type": "string",
                    "description": "补充技术事实、工具约束与关注点；不是用户目标，不要写预选路径",
                },
            },
            "required": ["requirement"],
        },
    )
    async def judge_route_tool(args):
        requirement = args.get("requirement")
        if not isinstance(requirement, str) or not requirement.strip():
            return _error("缺少必填参数: requirement")
        originals = list(original_user_messages or [])
        if not originals or not originals[-1].strip():
            return _error("缺少本轮真实用户原文，无法选型；请发送用户消息后重试")
        try:
            path, verdict = await route_judge.judge(
                requirement.strip(),
                original_user_request=originals[-1],
                prior_user_messages=originals[:-1],
            )
        except Exception as e:
            return _error(f"选型裁判调用失败: {type(e).__name__}: {e}")
        return _text({"path": path, "verdict": verdict})

    @tool(
        "judge_visual",
        "独立视觉评委：一次独立的 LLM 调用，依据 gateway 提供的真实用户原文检查效果图，"
        "返回 pass/fail 与逐条理由。用作自定义视觉（HTML 特效、复刻样式）向用户汇报完成前的"
        "验收门禁——你自己的截图检查是初审，它是终审。"
        "图片来源：实时 code_render/活特效用 get_preview_frame/get_preview_sequence 获取"
        "画布合成图；活 HTML 离屏预览用 preview_html；固定素材用 add_media 的 frames/image。参考图先用 "
        "read_media/get_preview_frame 读取——JSON 的 imageHandles 包含全部图片句柄（单图也有 imageHandle）；效果图"
        "句柄传 imageHandles（1~4 个），任务涉及源图时其句柄传 referenceHandles（0~4 个）。"
        "多段剪辑首次终审传 overviewTimestamps 覆盖全部需验收段落，服务端自动补入多批四宫格；"
        "此时 imageHandles 只传 0~3 个细节图，不要把两批互不完整的证据分别当作整片终审。"
        "静态帧不能验证实际速率、同步播放或全程硬切，这些应另外核对时间线数据。"
        "参考图句柄一经在此使用即固定、永不淘汰，同一张参考图可锚定多轮迭代。"
        "requirement 只写技术事实、图片说明与检查关注点，不能新增、放宽或改写用户目标；"
        "原始需求与仍适用的历史纠正由 gateway 独立提供，缺少真实用户原文时拒绝评审。"
        "SIDE-BY-SIDE：恰好 1 效果图 + 1 参考图的复刻核对，设 sideBySide=true——两图拼成"
        "同尺度单图再评，避免跨图尺度/色差误判。pass=false 时按给出的理由迭代（改 HTML、"
        "重渲预览、重新评审）；通过后才可汇报完成。",
        {
            "type": "object",
            "properties": {
                "requirement": {
                    "type": "string",
                    "description": "技术事实、图片说明与检查关注点；不是验收标准，不得增添或放宽用户要求",
                },
                "imageHandles": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "1~4 个效果图句柄；提供 overviewTimestamps 时为 0~3 个补充细节图",
                },
                "overviewTimestamps": {
                    "type": "array",
                    "items": {"type": "number"},
                    "minItems": 1,
                    "maxItems": MAX_SEQUENCE_FRAMES,
                    "description": "多段剪辑终审：每个需验收段落的代表时刻（秒，按时间排列）。服务端自动抓取完整联系表作为效果图1，与细节图一起送评，避免两批证据交替缺段；不能与 sideBySide 同用。静态帧不能证明慢放倍率或同步播放。",
                },
                "referenceHandles": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "0~4 个参考图句柄，效果图对照它们评判（固定、永不淘汰）",
                },
                "sideBySide": {
                    "type": "boolean",
                    "description": "true = 评判前把效果图与参考图拼成一张同尺度对比图；要求恰好 1 个 imageHandle + 1 个 referenceHandle；1:1 复刻核对推荐开启",
                },
            },
            "required": ["requirement", "imageHandles"],
        },
    )
    async def judge_visual_tool(args):
        requirement = args.get("requirement")
        if not isinstance(requirement, str) or not requirement.strip():
            return _error("缺少必填参数: requirement")
        originals = list(original_user_messages or [])
        if not originals or not originals[-1].strip():
            return _error("缺少本轮真实用户原文，无法验收；请发送用户消息后重试")
        overview_stamps = args.get("overviewTimestamps")
        if overview_stamps is not None:
            if (
                not isinstance(overview_stamps, list)
                or not 1 <= len(overview_stamps) <= MAX_SEQUENCE_FRAMES
                or not all(isinstance(t, (int, float)) and not isinstance(t, bool) and 0 <= t < float("inf") for t in overview_stamps)
                or overview_stamps != sorted(overview_stamps)
            ):
                return _error("overviewTimestamps 必须是按时间排列的 1~24 个非负有限秒数")
            if args.get("sideBySide"):
                return _error("完整联系表不能与 sideBySide 同用")

        def _resolve_handles(key: str, lo: int, hi: int) -> list[tuple[bytes, str]] | dict:
            handles = args.get(key)
            if handles is None:
                handles = []
            if (
                not isinstance(handles, list)
                or not lo <= len(handles) <= hi
                or not all(isinstance(h, str) for h in handles)
            ):
                return _error(f"{key} 必须是 {lo}~{hi} 个图片工具返回的句柄字符串")
            images: list[tuple[bytes, str]] = []
            for handle in handles:
                entry = image_handles.get(handle)
                if entry is None:
                    return _error(
                        f"图片句柄 {handle} 不存在或已被淘汰——"
                        "请重新调用 read_media/get_preview_frame 获取"
                    )
                b64_data, mime = entry
                try:
                    images.append((base64.b64decode(b64_data), mime))
                except Exception:
                    return _error(f"图片句柄 {handle} 数据损坏")
            return images

        result_images = _resolve_handles("imageHandles", 0 if overview_stamps else 1, 3 if overview_stamps else 4)
        if isinstance(result_images, dict):
            return result_images
        reference_images = _resolve_handles("referenceHandles", 0, 4)
        if isinstance(reference_images, dict):
            return reference_images
        pinned_handles.update(args.get("referenceHandles") or [])

        side_by_side = bool(args.get("sideBySide"))
        if side_by_side and (len(result_images) != 1 or len(reference_images) != 1):
            return _error("sideBySide 需要恰好 1 个 imageHandles + 1 个 referenceHandles")

        if overview_stamps:
            try:
                overview = await call_editor(session_id, "preview.capture_sequence", {
                    "timestamps": overview_stamps, "cellWidth": 640, "dedupe": False,
                })
                raw_images = overview.get("images") or [overview]
                overview_images = []
                image_evidence = []
                for image in raw_images:
                    data_url = image["dataUrl"]
                    header, b64_data = data_url.split(",", 1)
                    mime = header[5:].split(";", 1)[0]
                    if mime not in ("image/png", "image/jpeg", "image/webp"):
                        raise ValueError("Unexpected overview image format")
                    overview_images.append((base64.b64decode(b64_data, validate=True), mime))
                    image_evidence.append({
                        key: image[key]
                        for key in ("width", "height", "frames")
                        if key in image
                    })
                result_images[0:0] = overview_images
                evidence = {
                    key: overview[key]
                    for key in ("sampled", "kept", "dropped", "frames", "warning", "missingMedia")
                    if key in overview
                }
                evidence["images"] = image_evidence
                requirement = (
                    f"效果图1~{len(overview_images)}是服务端刚抓取的时间线四宫格，"
                    "images 中每项与效果图顺序一一对应，frames 单位为秒："
                    f"{json.dumps(evidence, ensure_ascii=False)}；后续效果图为补充细节。\n{requirement}"
                )
            except Exception as e:
                return _error(f"完整联系表取证失败: {e}")

        try:
            passed, verdict = await visual_judge.judge(
                requirement.strip(), result_images, reference_images,
                side_by_side=side_by_side,
                original_user_request=originals[-1],
                prior_user_messages=originals[:-1],
            )
        except Exception as e:
            return _error(f"评委调用失败: {type(e).__name__}: {e}")
        return _text({"pass": passed, "verdict": verdict})

    @tool(
        "music_skill",
        "配乐生成（music.generate）的 prompt 写作规范与示例。用户要配乐/背景音乐，或你要把一句"
        "模糊需求完善成可用的配乐要求时，先读本工具再写 prompt。固定纯器乐，不接受歌词与人声。",
        {},
    )
    async def music_skill_tool(args):
        skill_path = (
            Path(__file__).resolve().parent / "skills" / "music-generation" / "SKILL.md"
        )
        try:
            content = skill_path.read_text(encoding="utf-8")
        except OSError as e:
            return _error(f"配乐 skill 读取失败: {e}")
        return {"content": [{"type": "text", "text": content}]}

    @tool(
        "sfx_skill",
        "音效生成（sfx.generate）的 prompt 写作规范、参数与示例。用户要音效、环境声、"
        "转场音、动作声，或你要把模糊需求完善成可用的音效要求时，先读本工具再写 prompt。",
        {},
    )
    async def sfx_skill_tool(args):
        skill_path = (
            Path(__file__).resolve().parent
            / "skills"
            / "sound-effects-generation"
            / "SKILL.md"
        )
        try:
            content = skill_path.read_text(encoding="utf-8")
        except OSError as e:
            return _error(f"音效 skill 读取失败: {e}")
        return {"content": [{"type": "text", "text": content}]}

    @tool(
        "speech_skill",
        "文本生语音（speech.list_voices / speech.generate）的完整使用指引。用户要配音、旁白，"
        "用参考音频，或用“轻柔女声”等文字描述设计音色时先读本工具。支持官方 referenceId、"
        "referenceAssetId + referenceText、voiceDescription 三种单次方式，不创建云端持久音色。",
        {},
    )
    async def speech_skill_tool(args):
        skill_path = (
            Path(__file__).resolve().parent / "skills" / "speech-generation" / "SKILL.md"
        )
        try:
            content = skill_path.read_text(encoding="utf-8")
        except OSError as e:
            return _error(f"配音 skill 读取失败: {e}")
        return {"content": [{"type": "text", "text": content}]}

    return create_sdk_mcp_server(
        name="opencut",
        version="1.0.0",
        tools=[
            list_commands,
            get_editor_state,
            execute_command,
            get_preview_frame,
            get_preview_sequence,
            read_media,
            understand_audio,
            supply_media_window,
            judge_route_tool,
            judge_visual_tool,
            add_media_tool,
            preview_html_tool,
            fx_components_tool,
            music_skill_tool,
            sfx_skill_tool,
            speech_skill_tool,
        ],
    )


async def editor_websocket_endpoint(websocket: WebSocket) -> None:
    """浏览器编辑器 WS 入口：/ws/editor?session_id=...&token=..."""
    session_id = websocket.query_params.get("session_id", "")
    token = websocket.query_params.get("token", "")

    try:
        user_id = await auth.resolve_user_id(token)
    except Exception:
        await websocket.close(code=4401, reason="Unauthorized")
        return

    session = await db.fetchrow(
        "SELECT user_id, project_id FROM agent_sessions WHERE session_id = $1", session_id
    )
    if session is None or session["user_id"] != user_id:
        await websocket.close(code=4403, reason="Forbidden")
        return

    # 同一会话的新连接顶替旧连接（用户在新标签页打开了编辑器）
    old = _editor_sockets.get(session_id)
    if old is not None:
        try:
            await old.close(code=1013, reason="Replaced by a newer connection")
        except Exception:
            pass

    await websocket.accept()
    _editor_sockets[session_id] = websocket
    _editor_info.pop(session_id, None)
    logger.info(f"[bridge] 编辑器已连接: session={session_id[:8]}")

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                message = json.loads(raw)
            except Exception:
                continue
            if not isinstance(message, dict) or _editor_sockets.get(session_id) is not websocket:
                continue
            msg_type = message.get("type")
            if msg_type == "hello" and message.get("role") == "editor":
                project_id = message.get("projectId")
                if project_id is not None and project_id != session["project_id"]:
                    await websocket.close(code=4403, reason="Editor project does not match session")
                    break
                revision = message.get("projectRevision")
                _editor_info[session_id] = {
                    "projectId": project_id,
                    "projectName": message.get("projectName"),
                    "projectRevision": revision,
                    "ready": message.get("ready") is True and project_id == session["project_id"]
                    and isinstance(revision, int) and not isinstance(revision, bool),
                }
            elif msg_type == "response":
                request_id = message.get("id")
                entry = _pending.get(request_id)
                if not entry or entry[2] is not websocket:
                    continue
                _pending.pop(request_id)
                fut, timer, _ = entry
                timer.cancel()
                if fut.done():
                    continue
                if message.get("ok"):
                    fut.set_result(message.get("result"))
                else:
                    fut.set_exception(
                        RuntimeError(str(message.get("error") or "Unknown editor error"))
                    )
    except WebSocketDisconnect:
        pass
    except Exception as e:
        logger.warning(f"[bridge] 连接异常: session={session_id[:8]}, error={e}")
    finally:
        if _editor_sockets.get(session_id) is websocket:
            _editor_sockets.pop(session_id, None)
            _editor_info.pop(session_id, None)
            logger.info(f"[bridge] 编辑器已断开: session={session_id[:8]}")
        # 只失败本连接上下发的请求：连接被新标签页顶替时，已发往新连接的请求不受影响
        for req_id, (fut, timer, req_ws) in list(_pending.items()):
            if req_ws is websocket:
                timer.cancel()
                if not fut.done():
                    fut.set_exception(EditorNotConnectedError("编辑器连接已断开"))
                _pending.pop(req_id, None)
