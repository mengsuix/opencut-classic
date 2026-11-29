import asyncio
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from claude_agent_sdk import ResultMessage
from fastapi import HTTPException, WebSocketDisconnect

from app import editor_bridge, visual_judge
from app.agent_service import AgentService, _SessionState
from app.api import media


class FakeSocket:
    def __init__(self, session_id):
        self.query_params = {"session_id": session_id, "token": "test"}
        self.headers = {"host": "localhost:8787"}
        self.incoming = asyncio.Queue()
        self.accepted = asyncio.Event()

    async def accept(self):
        self.accepted.set()

    async def close(self, **kwargs):
        pass

    async def receive_text(self):
        message = await self.incoming.get()
        if message is None:
            raise WebSocketDisconnect()
        return json.dumps(message)


class GatewaySafetyTest(unittest.IsolatedAsyncioTestCase):
    def test_visual_pass_parsing_is_fail_closed(self):
        for text, expected in [
            ("PASS: true", True), ("PASS: TRUE\nREASON: fine", True),
            ("PASS: false — true only after fixes", False),
            ("PASS: truest", False), ("PASS: untrue", False),
            ("PASS:", False), ("REASON: true", False),
        ]:
            with self.subTest(text=text):
                self.assertIs(visual_judge._parse_pass(text), expected)

    async def test_only_request_owner_socket_can_complete_response(self):
        owner, other = FakeSocket("owner"), FakeSocket("other")
        with mock.patch.object(editor_bridge.auth, "resolve_user_id", new=mock.AsyncMock(return_value="user")), mock.patch.object(editor_bridge.db, "fetchrow", new=mock.AsyncMock(return_value={"user_id": "user", "project_id": "project"})):
            tasks = [asyncio.create_task(editor_bridge.editor_websocket_endpoint(ws)) for ws in [owner, other]]
            try:
                await asyncio.wait_for(owner.accepted.wait(), 1)
                await asyncio.wait_for(other.accepted.wait(), 1)
                future = asyncio.get_running_loop().create_future()
                timer = mock.Mock()
                editor_bridge._pending["test-owner-request"] = (future, timer, owner)
                await other.incoming.put({"type": "response", "id": "test-owner-request", "ok": True, "result": "wrong"})
                await asyncio.sleep(0)
                self.assertFalse(future.done())
                self.assertIn("test-owner-request", editor_bridge._pending)
                timer.cancel.assert_not_called()
                await owner.incoming.put({"type": "response", "id": "test-owner-request", "ok": True, "result": "correct"})
                self.assertEqual(await asyncio.wait_for(future, 1), "correct")
                timer.cancel.assert_called_once()
            finally:
                for ws in [owner, other]:
                    await ws.incoming.put(None)
                await asyncio.gather(*tasks)
                editor_bridge._pending.pop("test-owner-request", None)

    def _state(self):
        client = mock.MagicMock()
        client.interrupt = mock.AsyncMock()
        client.query = mock.AsyncMock()
        state = _SessionState(session_id="test", project_id="project", user_id="user", created_at=1, client=client, turn_open=True)
        state.change_log.append({"ok": True, "category": "modified"})
        service = AgentService()
        service._sessions[state.session_id] = state
        return service, state, client

    async def test_unfinished_previous_turn_blocks_new_query_on_timeout(self):
        service, state, client = self._state()
        state.original_user_messages.append("previous original")
        clock = SimpleNamespace(time=mock.Mock(side_effect=[0, 21]))
        with mock.patch("app.agent_service.asyncio.get_running_loop", return_value=clock), mock.patch("app.agent_service.db.execute", new=mock.AsyncMock()) as persist:
            events = [event async for event in service.send_message_stream("test", "new message")]
        self.assertEqual(state.original_user_messages, ["previous original"])
        persist.assert_not_awaited()
        client.interrupt.assert_awaited_once()
        client.query.assert_not_awaited()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].event, "error")
        self.assertTrue(events[0].data["recoverable"])
        self.assertEqual(state.turn_count, 0)
        self.assertTrue(state.turn_open)
        self.assertEqual(len(state.change_log), 1)

    async def test_finished_previous_turn_allows_next_query(self):
        service, state, client = self._state()
        def result():
            return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="test")
        state.messages.put_nowait(result())
        client.query.side_effect = lambda _: state.messages.put_nowait(result())
        with mock.patch("app.agent_service.db.execute", new=mock.AsyncMock()):
            events = [event async for event in service.send_message_stream("test", "new message")]
        self.assertEqual(state.original_user_messages, ["new message"])
        client.query.assert_awaited_once_with("new message")
        self.assertEqual(events[-1].event, "result")
        self.assertEqual(state.turn_count, 1)


class MediaUploadTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.object(media.config, "AGENT_DATA_DIR", self.root))
        self.resolve = self.enterContext(mock.patch.object(media, "resolve_user_id", new=mock.AsyncMock(return_value="user")))
        self.owner = self.enterContext(mock.patch.object(media.db, "fetchval", new=mock.AsyncMock(return_value="user")))
        self.enterContext(mock.patch.object(media, "_UPLOAD_SLOTS", asyncio.Semaphore(4)))
        self.enterContext(mock.patch.object(media, "_SAVE_LOCK", asyncio.Lock()))

    def _request(self, chunks, content_type="video/webm"):
        async def stream():
            for chunk in chunks:
                yield chunk
        return SimpleNamespace(headers={"content-type": content_type}, stream=mock.Mock(side_effect=stream))

    def test_configured_limits_and_no_anonymous_download_route(self):
        self.assertEqual(media.MAX_UPLOAD_BYTES, 64 * 1024 * 1024)
        self.assertEqual(media.MAX_SESSION_BYTES, 256 * 1024 * 1024)
        self.assertEqual(media.MAX_TOTAL_BYTES, 2 * 1024 * 1024 * 1024)
        self.assertEqual([(route.path, route.methods) for route in media.router.routes], [("/sessions/{session_id}/media", {"POST"})])

    async def test_upload_limit_stops_reading_without_writing(self):
        consumed = []
        async def stream():
            for chunk in [b"123", b"456", b"never read"]:
                consumed.append(chunk)
                yield chunk
        request = SimpleNamespace(headers={"content-type": "video/webm"}, stream=stream)
        with mock.patch.object(media, "MAX_UPLOAD_BYTES", 5), mock.patch.object(media, "_save_window") as save:
            with self.assertRaises(HTTPException) as error:
                await media.upload_media_window("session", request, "Bearer test")
        self.assertEqual(error.exception.status_code, 413)
        self.assertEqual(consumed, [b"123", b"456"])
        save.assert_not_called()
        self.assertFalse((self.root / "media").exists())

    async def test_upload_within_limit_returns_only_session_bound_handle(self):
        for content_type, ext in [("video/webm", ".webm"), ("video/mp4", ".mp4")]:
            request = self._request([b"123", b"45"], content_type)
            with mock.patch.object(media, "MAX_UPLOAD_BYTES", 5):
                result = await media.upload_media_window("session", request, "Bearer test")
            self.assertEqual(set(result), {"mediaHandle", "fileName"})
            self.assertEqual(result["mediaHandle"], "media/" + result["fileName"])
            self.assertRegex(result["fileName"], r"^m-\d+-[0-9a-f]{32}" + ext.replace(".", r"\.") + "$")
            self.assertEqual((self.root / "media" / "session" / result["fileName"]).read_bytes(), b"12345")
        self.resolve.assert_awaited_with("test")
        self.owner.assert_awaited_with("SELECT user_id FROM agent_sessions WHERE session_id = $1", "session")

    async def test_empty_upload_is_rejected_without_file(self):
        with self.assertRaises(HTTPException) as error:
            await media.upload_media_window("session", self._request([b""]), "Bearer test")
        self.assertEqual(error.exception.status_code, 400)
        self.assertFalse((self.root / "media").exists())

    async def test_auth_session_and_content_type_fail_before_reading(self):
        for owner, content_type, status in [(None, "video/webm", 404), ("other", "video/webm", 403), ("user", "image/png", 415)]:
            self.owner.return_value = owner
            request = self._request([b"never read"], content_type)
            with self.subTest(status=status), self.assertRaises(HTTPException) as error:
                await media.upload_media_window("session", request, "Bearer test")
            self.assertEqual(error.exception.status_code, status)
            request.stream.assert_not_called()
        request = self._request([b"never read"])
        self.resolve.side_effect = HTTPException(status_code=401, detail="unauthorized")
        self.owner.reset_mock()
        with self.assertRaises(HTTPException) as error:
            await media.upload_media_window("session", request, None)
        self.assertEqual(error.exception.status_code, 401)
        self.owner.assert_not_awaited()
        request.stream.assert_not_called()
        self.assertFalse((self.root / "media").exists())

    async def test_session_and_total_quotas_reject_without_writing(self):
        for scope in ["session", "total"]:
            with self.subTest(scope=scope):
                existing = self.root / "media" / ("session" if scope == "session" else "other") / "existing.webm"
                existing.parent.mkdir(parents=True, exist_ok=True)
                existing.write_bytes(b"1234")
                with mock.patch.object(media, "MAX_SESSION_BYTES", 5 if scope == "session" else 100), mock.patch.object(media, "MAX_TOTAL_BYTES", 5 if scope == "total" else 100):
                    with self.assertRaises(HTTPException) as error:
                        await media.upload_media_window("session", self._request([b"ab"]), "Bearer test")
                self.assertEqual(error.exception.status_code, 429)
                self.assertEqual(list((self.root / "media").glob("*/*")), [existing])
                existing.unlink()

    async def test_concurrent_uploads_enforce_quota_atomically(self):
        with mock.patch.object(media, "MAX_SESSION_BYTES", 5):
            results = await asyncio.gather(*(media.upload_media_window("session", self._request([b"1234"]), "Bearer test") for _ in range(2)), return_exceptions=True)
        self.assertEqual(sum(isinstance(result, dict) for result in results), 1)
        errors = [result for result in results if isinstance(result, HTTPException)]
        self.assertEqual([error.status_code for error in errors], [429])
        self.assertEqual(sum(path.stat().st_size for path in (self.root / "media").glob("*/*")), 4)

    async def test_four_upload_slots_reject_fifth_and_recover(self):
        ready = asyncio.Event()
        release = asyncio.Event()
        entered = 0
        async def stream():
            nonlocal entered
            entered += 1
            if entered == 4:
                ready.set()
            await release.wait()
            yield b"webm"
        request = SimpleNamespace(headers={"content-type": "video/webm"}, stream=stream)
        tasks = [asyncio.create_task(media.upload_media_window("session", request, "Bearer test")) for _ in range(4)]
        try:
            await asyncio.wait_for(ready.wait(), 1)
            fifth = self._request([b"never read"])
            with self.assertRaises(HTTPException) as error:
                await media.upload_media_window("session", fifth, "Bearer test")
            self.assertEqual(error.exception.status_code, 429)
            fifth.stream.assert_not_called()
        finally:
            release.set()
            results = await asyncio.gather(*tasks)
        self.assertEqual(len(results), 4)
        self.assertFalse(media._UPLOAD_SLOTS.locked())
        self.assertIn("mediaHandle", await media.upload_media_window("session", self._request([b"webm"]), "Bearer test"))

    def test_media_directory_lookup_does_not_create_directory(self):
        self.assertEqual(media._media_dir("session"), self.root / "media" / "session")
        self.assertFalse((self.root / "media").exists())

    async def test_cancelled_save_waits_for_thread_and_holds_quota_lock_until_cleanup(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        second_read = asyncio.Event()
        release = threading.Event()
        written = []
        original_save = media._save_window
        def save(session_id, name, body):
            if body == b"cancel":
                loop.call_soon_threadsafe(started.set)
                if not release.wait(3):
                    raise TimeoutError("test write gate timed out")
            original_save(session_id, name, body)
            written.append(self.root / "media" / session_id / name)
        async def stream():
            second_read.set()
            yield b"next"
        second_request = SimpleNamespace(headers={"content-type": "video/webm"}, stream=stream)
        second = None
        with mock.patch.object(media, "_save_window", side_effect=save) as writer:
            first = asyncio.create_task(media.upload_media_window("session", self._request([b"cancel"]), "Bearer test"))
            try:
                await asyncio.wait_for(started.wait(), 1)
                first.cancel()
                await asyncio.sleep(0)
                self.assertFalse(first.done())
                self.assertTrue(media._SAVE_LOCK.locked())
                second = asyncio.create_task(media.upload_media_window("session", second_request, "Bearer test"))
                await asyncio.wait_for(second_read.wait(), 1)
                await asyncio.sleep(0)
                self.assertEqual(writer.call_count, 1)
                self.assertFalse(second.done())
                release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(first, 2)
                result = await asyncio.wait_for(second, 2)
                self.assertEqual(writer.call_count, 2)
                self.assertFalse(written[0].exists())
                remaining = self.root / "media" / "session" / result["fileName"]
                self.assertEqual(remaining.read_bytes(), b"next")
                self.assertEqual(list((self.root / "media").glob("*/*")), [remaining])
                self.assertFalse(media._SAVE_LOCK.locked())
                self.assertFalse(media._UPLOAD_SLOTS.locked())
            finally:
                release.set()
                await asyncio.gather(first, *([second] if second else []), return_exceptions=True)

    async def test_failed_stream_leaves_no_file_and_releases_slot(self):
        async def stream():
            yield b"partial"
            raise RuntimeError("disconnected")
        request = SimpleNamespace(headers={"content-type": "video/webm"}, stream=stream)
        with self.assertRaisesRegex(RuntimeError, "disconnected"):
            await media.upload_media_window("session", request, "Bearer test")
        self.assertFalse((self.root / "media").exists())
        self.assertFalse(media._UPLOAD_SLOTS.locked())


if __name__ == "__main__":
    unittest.main()
