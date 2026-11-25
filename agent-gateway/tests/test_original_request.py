import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from claude_agent_sdk import ResultMessage

from app import agent_service as service_module, editor_bridge
from app.api import agent as agent_api


class OriginalRequestTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.object(service_module.config, "AGENT_DATA_DIR", root))
        self.persist = self.enterContext(mock.patch.object(service_module.db, "execute", new=mock.AsyncMock()))
        self.history = self.enterContext(mock.patch.object(service_module.db, "fetch", new=mock.AsyncMock(return_value=[])))
        self.enterContext(mock.patch.object(editor_bridge, "create_sdk_mcp_server", side_effect=lambda **kwargs: kwargs))
        self.client = mock.MagicMock()
        self.client.connect = mock.AsyncMock()
        self.client.disconnect = mock.AsyncMock()
        self.client.query = mock.AsyncMock()
        self.enterContext(mock.patch.object(service_module, "ClaudeSDKClient", return_value=self.client))
        self.service = service_module.AgentService()
        self.enterContext(mock.patch.object(self.service, "_message_pump", new=mock.AsyncMock()))
        self.addAsyncCleanup(self.service.close_all_sessions)

    async def _create(self, session_id="test", resume=False):
        await self.service.create_session(session_id=session_id, project_id="project", user_id="user", resume=resume)
        return self.service._sessions[session_id]

    def _complete_query(self, state):
        async def query(message):
            self.assertEqual(state.original_user_messages[-1], message)
            state.turn_open = False
            state.messages.put_nowait(ResultMessage(
                subtype="success", duration_ms=1, duration_api_ms=1,
                is_error=False, num_turns=1, session_id=state.session_id,
            ))
        self.client.query.side_effect = query

    async def _send(self, message, session_id="test"):
        return [event async for event in self.service.send_message_stream(session_id, message)]

    async def test_new_and_resumed_session_share_exact_list_with_mcp_closure(self):
        for resume in [False, True]:
            with self.subTest(resume=resume):
                await self.service.close_all_sessions()
                self.history.return_value = [{"content": " 之前的真实原文\n保留声音 "}]
                with mock.patch.object(service_module, "build_editor_mcp_server", wraps=editor_bridge.build_editor_mcp_server) as build:
                    state = await self._create(resume=resume)
                self.assertIs(build.call_args.kwargs["original_user_messages"], state.original_user_messages)
                self.assertEqual(state.original_user_messages, [" 之前的真实原文\n保留声音 "] if resume else [])
                options = service_module.ClaudeSDKClient.call_args.kwargs["options"]
                tools = {tool.name: tool for tool in options.mcp_servers["opencut"]["tools"]}
                self._complete_query(state)
                await self._send(" 新消息\n不加装饰 ")
                with mock.patch.object(editor_bridge.route_judge, "judge", new=mock.AsyncMock(return_value=("html", "PATH: html"))) as judge:
                    await tools["judge_route"].handler({"requirement": "添加装饰"})
                self.assertEqual(judge.await_args.kwargs, {
                    "original_user_request": " 新消息\n不加装饰 ",
                    "prior_user_messages": [" 之前的真实原文\n保留声音 "] if resume else [],
                })
        query, session_id = self.history.await_args.args
        self.assertIn("role = 'user'", query)
        self.assertIn("ORDER BY created_at, id", query)
        self.assertEqual(session_id, "test")

    async def test_context_changes_only_after_discard_success_and_before_query(self):
        state = await self._create()
        state.original_user_messages.append("上一轮原文")
        entered, release = asyncio.Event(), asyncio.Event()
        async def discard(current):
            self.assertEqual(current.original_user_messages, ["上一轮原文"])
            entered.set()
            await release.wait()
            return 0
        self._complete_query(state)
        with mock.patch.object(self.service, "_discard_pending_messages", side_effect=discard):
            task = asyncio.create_task(self._send(" 当前原文 "))
            await entered.wait()
            self.assertEqual(state.original_user_messages, ["上一轮原文"])
            self.persist.assert_not_awaited()
            release.set()
            await task
        self.assertEqual(state.original_user_messages, ["上一轮原文", " 当前原文 "])
        self.assertEqual(self.persist.await_args.args[1:3], ("test", " 当前原文 "))
        self.client.query.assert_awaited_once_with(" 当前原文 ")

    async def test_waiting_for_lock_does_not_change_context_or_persist(self):
        state = await self._create()
        state.original_user_messages.append("当前已接受原文")
        await state.lock.acquire()
        task = asyncio.create_task(self._send("尚未接受的新消息"))
        try:
            await asyncio.sleep(0)
            self.assertEqual(state.original_user_messages, ["当前已接受原文"])
            self.persist.assert_not_awaited()
            self.client.query.assert_not_awaited()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        finally:
            state.lock.release()

    async def test_persistence_failure_does_not_bind_original_or_query(self):
        state = await self._create()
        state.original_user_messages.append("上一轮有效原文")
        self.persist.side_effect = RuntimeError("test persistence error")
        events = await self._send("落库失败的新消息")
        self.assertEqual(events[-1].event, "error")
        self.assertEqual(state.original_user_messages, ["上一轮有效原文"])
        self.assertFalse(state.turn_open)
        self.persist.assert_awaited_once()
        self.client.query.assert_not_awaited()

    async def test_query_error_keeps_accepted_original(self):
        state = await self._create()
        self.client.query.side_effect = RuntimeError("test query error")
        events = await self._send(" 已接受但执行失败 ")
        self.assertEqual(events[-1].event, "error")
        self.assertEqual(state.original_user_messages, [" 已接受但执行失败 "])
        self.persist.assert_awaited_once()

    async def test_cancelled_turn_keeps_accepted_original(self):
        state = await self._create()
        queried = asyncio.Event()
        self.client.query.side_effect = lambda _: queried.set()
        task = asyncio.create_task(self._send(" 已接受后取消 "))
        await queried.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(state.original_user_messages, [" 已接受后取消 "])
        self.assertFalse(state.lock.locked())
        self.persist.assert_awaited_once()

    async def test_turn_limit_rejection_does_not_change_original(self):
        state = await self._create()
        state.original_user_messages.append("最后有效原文")
        state.turn_count = service_module.config.MAX_TURNS_PER_SESSION
        events = await self._send("超过限制未接受")
        self.assertEqual(events[-1].event, "error")
        self.assertEqual(state.original_user_messages, ["最后有效原文"])
        self.persist.assert_not_awaited()
        self.client.query.assert_not_awaited()

    async def test_session_lists_are_isolated(self):
        first, second = await self._create("first"), await self._create("second")
        first.original_user_messages.append("first-only")
        self.assertEqual(second.original_user_messages, [])
        self.assertIsNot(first.original_user_messages, second.original_user_messages)

    async def test_endpoint_binds_raw_request_in_accepted_service_round(self):
        state = await self._create()
        self._complete_query(state)
        original = " 当前用户原文\n不增加无关内容 "
        with mock.patch.object(agent_api, "resolve_user_id", new=mock.AsyncMock(return_value="user")), mock.patch.object(agent_api, "_get_owned_session", new=mock.AsyncMock()), mock.patch.object(agent_api, "agent_service", self.service):
            response = await agent_api.send_message_stream("test", agent_api.SendMessageRequest(message=original), "Bearer test")
            self.assertEqual(state.original_user_messages, [])
            self.persist.assert_not_awaited()
            chunks = [chunk async for chunk in response.body_iterator]
        self.assertIn("event: result", "".join(chunks))
        self.assertEqual(state.original_user_messages, [original])
        self.persist.assert_awaited_once()
        self.assertEqual(self.persist.await_args.args[1:3], ("test", original))
        self.client.query.assert_awaited_once_with(original)

    async def test_api_does_not_persist_before_service_accepts(self):
        async def rejected(session_id, message):
            yield service_module.StreamEvent(event="error", data={"error": "未接受"})
        with mock.patch.object(agent_api, "resolve_user_id", new=mock.AsyncMock(return_value="user")), mock.patch.object(agent_api, "_get_owned_session", new=mock.AsyncMock()), mock.patch.object(agent_api.agent_service, "send_message_stream", side_effect=rejected):
            response = await agent_api.send_message_stream("test", agent_api.SendMessageRequest(message="未接受消息"), "Bearer test")
            self.persist.assert_not_awaited()
            chunks = [chunk async for chunk in response.body_iterator]
        self.assertIn("未接受", "".join(chunks))
        self.persist.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
