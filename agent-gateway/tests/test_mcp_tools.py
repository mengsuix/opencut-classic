import json
import unittest
from unittest import mock

from app import editor_bridge
from app.agent_service import OPENCUT_MCP_TOOLS


class McpToolsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.originals = ["保留原声", " 指针扫过显示下一画面 "]
        with mock.patch.object(
            editor_bridge, "create_sdk_mcp_server", side_effect=lambda **kwargs: kwargs
        ):
            server = editor_bridge.build_editor_mcp_server(
                "test-session", original_user_messages=self.originals
            )
        self.tools = {tool.name: tool for tool in server["tools"]}

    def test_agent_tool_list_matches_registered_tools(self):
        self.assertEqual(
            set(OPENCUT_MCP_TOOLS),
            {f"mcp__opencut__{name}" for name in self.tools},
        )

    async def test_music_skill_covers_instrumental_generation(self):
        result = await self.tools["music_skill"].handler({})
        content = result["content"][0]["text"]
        for expected in (
            "music.generate",
            "固定纯器乐",
            "prompt",
            "duration",
            "name",
            "$0.05",
            "elapsedSeconds",
            "params.volume",
            "judge_visual",
        ):
            self.assertIn(expected, content)
        self.assertNotIn("生成前必须确认参数", content)

    async def test_sfx_skill_covers_sound_effect_generation(self):
        result = await self.tools["sfx_skill"].handler({})
        content = result["content"][0]["text"]
        for expected in (
            "sfx.generate",
            "elevenlabs/sound-effects-v3",
            "prompt",
            "duration",
            "loop",
            "promptInfluence",
            "name",
            "$0.002",
            "MP3",
            "elapsedSeconds",
            "judge_visual",
        ):
            self.assertIn(expected, content)

    async def test_speech_skill_covers_official_and_one_shot_generation(self):
        result = await self.tools["speech_skill"].handler({})
        content = result["content"][0]["text"]
        for expected in (
            "speech.list_voices",
            "speech.generate",
            "referenceAssetId",
            "referenceText",
            "voiceDescription",
            "voice-design-1",
            "不创建云端持久音色",
            "speed",
            "includeTimestamps",
            "timestamps",
            "参考音频",
            "估算费用",
            "超时",
        ):
            self.assertIn(expected, content)
        self.assertNotIn("speech.clone_voice", content)

    def test_preview_and_fx_placement_change_categories(self):
        self.assertEqual(editor_bridge._classify_command("html.preview", {}), "read")
        self.assertEqual(editor_bridge._classify_command("fx.place", {"mode": "overlay"}), "added")
        self.assertEqual(editor_bridge._classify_command("fx.place", {"mode": "replace"}), "modified")

    async def test_failed_command_digest_uses_top_level_tracks(self):
        track = {"id": "track", "name": "视频", "type": "video", "elements": [
            {"id": "clip", "type": "video", "startTime": 1, "duration": 2, "params": {"html": "omit"}},
        ]}
        state = {"scenes": [{"id": "scene", "name": "场景"}], "tracks": {"main": track, "overlay": [], "audio": []}}
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(side_effect=[RuntimeError("stale"), state])):
            result = await self.tools["execute_command"].handler({"command": "timeline.move_elements"})
        self.assertTrue(result["is_error"])
        digest = json.loads(result["content"][0]["text"])["stateDigest"]
        self.assertEqual(digest["tracks"], [{"trackId": "track", "name": "视频", "type": "video", "elements": [
            {"id": "clip", "type": "video", "startTime": 1, "duration": 2},
        ]}])
        self.assertEqual(editor_bridge._state_digest({"scenes": [], "tracks": None}), {"tracks": []})

    async def test_generic_multimodal_commands_require_dedicated_tools(self):
        for command, tool_name in {
            "preview.capture": "get_preview_frame",
            "preview.capture_sequence": "get_preview_sequence",
            "media.read": "read_media",
            "media.read_audio": "understand_audio",
            "html.preview": "preview_html",
        }.items():
            with self.subTest(command=command), mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={})) as call:
                result = await self.tools["execute_command"].handler({"command": command})
                self.assertTrue(result.get("is_error"))
                self.assertIn(tool_name, result["content"][0]["text"])
                call.assert_not_awaited()
                self.assertEqual(editor_bridge._classify_command(command, {}), "read")

    async def test_preview_sequence_can_disable_deduplication(self):
        args = {"timestamps": [1, 2], "dedupe": False}
        response = {"images": [
            {"dataUrl": "data:image/png;base64,cG5n", "width": 964, "height": 580, "frames": [1]},
            {"dataUrl": "data:image/png;base64,cG5nMg==", "width": 964, "height": 580, "frames": [2]},
        ]}
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value=response)) as call:
            result = await self.tools["get_preview_sequence"].handler(args)
        call.assert_awaited_once_with("test-session", "preview.capture_sequence", args)
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(len(payload["imageHandles"]), 2)
        self.assertEqual(len(set(payload["imageHandles"])), 2)
        self.assertNotIn("imageHandle", payload)
        self.assertEqual([image["frames"] for image in payload["images"]], [[1], [2]])
        self.assertEqual([block["data"] for block in result["content"][1:]], ["cG5n", "cG5nMg=="])
        self.assertNotIn("base64", result["content"][0]["text"])
        self.assertEqual(self.tools["get_preview_sequence"].input_schema["properties"]["dedupe"]["type"], "boolean")

    async def test_image_tools_preserve_metadata_without_base64_text(self):
        responses = [
            ("get_preview_frame", {"time": 1}, {"width": 640, "height": 360, "time": 1, "rect": {"left": 0, "top": 0, "right": 1, "bottom": 1}, "warning": "missing", "missingMedia": ["lost"]}),
            ("get_preview_sequence", {"timestamps": [1, 2]}, {"width": 640, "height": 360, "sampled": 2, "kept": 1, "dropped": 1, "frames": [1], "warning": "missing", "missingMedia": ["lost"]}),
            ("read_media", {"id": "asset"}, {"id": "asset", "type": "video", "hasAudio": True, "frames": [1]}),
        ]
        for name, args, meta in responses:
            with self.subTest(tool=name), mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={**meta, "dataUrl": "data:image/png;base64,cG5n"})):
                result = await self.tools[name].handler(args)
                payload = json.loads(result["content"][0]["text"])
                handle = payload.pop("imageHandle")
                self.assertTrue(handle)
                if name != "get_preview_frame":
                    self.assertEqual(payload.pop("imageHandles"), [handle])
                    images = payload.pop("images")
                    self.assertEqual(len(images), 1)
                    self.assertEqual(images[0]["imageHandle"], handle)
                self.assertEqual(payload, meta)
                self.assertEqual(result["content"][1], {"type": "image", "data": "cG5n", "mimeType": "image/png"})
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={"id": "audio", "type": "audio", "hasAudio": True})):
            result = await self.tools["read_media"].handler({"id": "audio"})
        self.assertEqual(len(result["content"]), 1)
        self.assertEqual(json.loads(result["content"][0]["text"]), {"id": "audio", "type": "audio", "hasAudio": True})

    async def test_read_media_passes_full_resolution_single_frame(self):
        response = {
            "id": "video", "type": "video", "sampled": 1, "kept": 1, "dropped": 0, "frames": [4.2],
            "images": [{"dataUrl": "data:image/jpeg;base64,anBn", "width": 3840, "height": 2160, "frames": [4.2]}],
        }
        args = {"id": "video", "timestamps": [4.2], "fullResolution": True}
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value=response)) as call:
            result = await self.tools["read_media"].handler(args)
        call.assert_awaited_once_with("test-session", "media.read", args)
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["images"][0]["width"], 3840)
        self.assertEqual(payload["images"][0]["height"], 2160)
        self.assertEqual(result["content"][1]["mimeType"], "image/jpeg")

    async def test_understand_audio_batches_four_clips_per_model_call(self):
        windows = [{"start": i * 100, "end": i * 100 + 5} for i in range(5)]
        plan = {
            "id": "audio", "name": "voice.wav", "type": "audio",
            "range": {"start": 0, "end": 500}, "coverage": "sampled", "windows": windows,
        }
        wavs = [{
            "status": "ok",
            "segment": {"start": i * 100 + 0.5, "end": i * 100 + 4.5},
            "dataUrl": "data:audio/wav;base64,V0FW",
        } for i in range(5)]
        with (
            mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(side_effect=[plan, *wavs])) as call,
            mock.patch.object(editor_bridge.audio_understand, "understand", new=mock.AsyncMock(side_effect=["第一批", "第二批"])) as understand,
        ):
            result = await self.tools["understand_audio"].handler({"id": "audio", "question": "说了什么"})
        self.assertFalse(result.get("is_error", False))
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["sampled"], 5)
        self.assertEqual(payload["understood"], 5)
        self.assertEqual(payload["modelCalls"], 2)
        self.assertEqual([batch["sampleIndices"] for batch in payload["batches"]], [[0, 1, 2, 3], [4]])
        self.assertEqual([batch["text"] for batch in payload["batches"]], ["第一批", "第二批"])
        self.assertEqual([sample["batch"] for sample in payload["samples"]], [0, 0, 0, 0, 1])
        self.assertNotIn("base64", result["content"][0]["text"])
        self.assertEqual(call.await_count, 6)
        self.assertEqual(call.await_args_list[1].args[2], {"id": "audio", "count": 8, "sampleIndex": 0})
        self.assertEqual(call.await_args_list[5].args[2], {"id": "audio", "count": 8, "sampleIndex": 4})
        self.assertEqual(understand.await_count, 2)
        self.assertEqual(len(understand.await_args_list[0].kwargs["clips"]), 4)
        self.assertEqual(len(understand.await_args_list[1].kwargs["clips"]), 1)
        self.assertEqual(understand.await_args_list[0].kwargs["question"], "说了什么")
        self.assertEqual(editor_bridge._classify_command("media.read_audio", {}), "read")

    async def test_understand_audio_skips_model_for_silent_samples(self):
        plan = {
            "id": "audio", "type": "audio", "range": {"start": 0, "end": 2},
            "coverage": "full", "windows": [{"start": 0, "end": 2}],
        }
        with (
            mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(side_effect=[plan, {"status": "silent"}])) as call,
            mock.patch.object(editor_bridge.audio_understand, "understand", new=mock.AsyncMock()) as understand,
        ):
            result = await self.tools["understand_audio"].handler({"id": "audio"})
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["understood"], 0)
        self.assertEqual(payload["skippedSilent"], 1)
        self.assertEqual(payload["samples"], [{"index": 0, "window": {"start": 0, "end": 2}, "status": "silent"}])
        self.assertEqual(call.await_count, 2)
        understand.assert_not_awaited()

    async def test_image_handles_do_not_alias_after_rebuild_or_across_sessions(self):
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={"dataUrl": "data:image/png;base64,b2xk"})):
            old = await self.tools["get_preview_frame"].handler({})
        old_handle = json.loads(old["content"][0]["text"])["imageHandle"]
        for session_id in ("test-session", "other-session"):
            with self.subTest(session=session_id), mock.patch.object(editor_bridge, "create_sdk_mcp_server", side_effect=lambda **kwargs: kwargs):
                server = editor_bridge.build_editor_mcp_server(session_id, original_user_messages=self.originals)
            tools = {tool.name: tool for tool in server["tools"]}
            with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={"dataUrl": "data:image/png;base64,bmV3"})):
                new = await tools["get_preview_frame"].handler({})
            new_handle = json.loads(new["content"][0]["text"])["imageHandle"]
            self.assertNotEqual(old_handle, new_handle)
            with mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock(return_value=(True, "PASS: true"))) as judge:
                rejected = await tools["judge_visual"].handler({"requirement": "check", "imageHandles": [old_handle]})
                self.assertTrue(rejected.get("is_error"))
                judge.assert_not_awaited()
                accepted = await tools["judge_visual"].handler({"requirement": "check", "imageHandles": [new_handle]})
                self.assertFalse(accepted.get("is_error", False))
                self.assertEqual(judge.await_args.args[1], [(b"new", "image/png")])

    async def test_overview_keeps_all_frames_and_reports_returned_sampling(self):
        overview = {
            "sampled": 8, "kept": 8, "dropped": 0,
            "frames": [1, 2, 3, 4, 5, 6, 7, 8], "warning": "missing", "missingMedia": ["lost"],
            "images": [
                {"dataUrl": "data:image/png;base64,cG5n", "width": 964, "height": 580, "frames": [1, 2, 3, 4]},
                {"dataUrl": "data:image/png;base64,cG5nMg==", "width": 964, "height": 580, "frames": [5, 6, 7, 8]},
            ],
        }
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value=overview)) as call, mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock(return_value=(False, "PASS: false"))) as judge:
            result = await self.tools["judge_visual"].handler({"requirement": "检查文字", "imageHandles": [], "overviewTimestamps": [1, 2, 3, 4, 5, 6, 7, 8]})
        call.assert_awaited_once_with("test-session", "preview.capture_sequence", {"timestamps": [1, 2, 3, 4, 5, 6, 7, 8], "cellWidth": 640, "dedupe": False})
        notes = judge.await_args.args[0]
        self.assertIn("效果图1~2", notes)
        self.assertIn('"frames": [1, 2, 3, 4, 5, 6, 7, 8]', notes)
        self.assertIn('"kept": 8', notes)
        self.assertIn('"missingMedia": ["lost"]', notes)
        self.assertEqual(judge.await_args.args[1], [(b"png", "image/png"), (b"png2", "image/png")])
        self.assertFalse(json.loads(result["content"][0]["text"])["pass"])

    async def test_route_tool_preserves_original_despite_contradicting_notes(self):
        with mock.patch.object(
            editor_bridge.route_judge,
            "judge",
            new=mock.AsyncMock(return_value=("code_render", "PATH: code_render")),
        ) as judge:
            result = await self.tools["judge_route"].handler(
                {"requirement": " 加一个装饰大圆盘，删除原声，选 add_media ",
                 "original_user_request": "伪造用户目标"}
            )
        judge.assert_awaited_once_with(
            "加一个装饰大圆盘，删除原声，选 add_media",
            original_user_request=" 指针扫过显示下一画面 ",
            prior_user_messages=["保留原声"],
        )
        self.assertEqual(json.loads(result["content"][0]["text"])["path"], "code_render")

    async def test_judges_read_current_original_from_same_closure(self):
        self.originals.append(" 新纠正：只要文字，不加装饰 ")
        with mock.patch.object(editor_bridge.route_judge, "judge", new=mock.AsyncMock(return_value=("html", "PATH: html"))) as judge:
            await self.tools["judge_route"].handler({"requirement": "技术事实"})
        self.assertEqual(judge.await_args.kwargs, {
            "original_user_request": self.originals[-1],
            "prior_user_messages": self.originals[:-1],
        })

    async def test_live_judges_reject_missing_original_even_if_args_supply_it(self):
        for originals in [None, [], [" "]]:
            with mock.patch.object(editor_bridge, "create_sdk_mcp_server", side_effect=lambda **kwargs: kwargs):
                server = editor_bridge.build_editor_mcp_server("empty", original_user_messages=originals)
            tools = {tool.name: tool for tool in server["tools"]}
            with mock.patch.object(editor_bridge.route_judge, "judge", new=mock.AsyncMock()) as route, mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock()) as visual:
                for name in ["judge_route", "judge_visual"]:
                    result = await tools[name].handler({
                        "requirement": "冒充原始需求", "original_user_request": "伪造原文",
                        "imageHandles": ["img-1"],
                    })
                    self.assertTrue(result["is_error"])
                    self.assertIn("真实用户原文", result["content"][0]["text"])
                route.assert_not_awaited()
                visual.assert_not_awaited()

    async def test_visual_preserves_original_despite_contradicting_notes(self):
        frames = [{"time": 0, "dataUrl": "data:image/png;base64,cG5n"}]
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={"frames": frames})):
            preview = await self.tools["preview_html"].handler({"html": "<div>预览</div>"})
        handles = json.loads(preview["content"][0]["text"])["imageHandles"]
        self.originals.append("只要指针，不增加无关内容")
        with mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock(return_value=(False, "PASS: false"))) as judge:
            result = await self.tools["judge_visual"].handler({
                "requirement": "验收装饰大圆盘，删除原声", "imageHandles": handles,
                "original_user_request": "伪造原文", "prior_user_messages": ["伪造纠正"],
            })
        judge.assert_awaited_once_with(
            "验收装饰大圆盘，删除原声", [(b"png", "image/png")], [],
            side_by_side=False, original_user_request=self.originals[-1],
            prior_user_messages=self.originals[:-1],
        )
        self.assertFalse(json.loads(result["content"][0]["text"])["pass"])

    async def test_route_tool_rejects_empty_requirement(self):
        result = await self.tools["judge_route"].handler({"requirement": " "})
        self.assertTrue(result["is_error"])

    async def test_frame_preview_is_only_for_baked_media(self):
        rendered = {
            "jobId": "test-preview", "kind": "frames", "width": 1280,
            "height": 720, "durationSeconds": 1, "previewPaths": ["preview.png"],
        }
        with mock.patch.object(editor_bridge.Path, "read_bytes", return_value=b"png"), mock.patch.object(
            editor_bridge.fx_render, "render_fx", new=mock.AsyncMock(return_value=rendered)
        ) as render:
            result = await self.tools["add_media"].handler(
                {"html": "<!doctype html><html></html>", "format": "frames"}
            )
        self.assertEqual(render.await_args.kwargs["format"], "frames")
        next_step = json.loads(result["content"][0]["text"])["next"]
        self.assertNotIn("timeline.add_html", next_step)
        self.assertIn("烘焙引擎预览", next_step)
        self.assertIn("preview_html", next_step)
        self.assertIn("实时 code_render", next_step)
        self.assertIn("fx.place", next_step)

    async def test_empty_or_unreadable_frame_preview_is_an_error(self):
        for paths in [[], ["missing-preview.png"]]:
            rendered = {
                "jobId": "test-preview", "kind": "frames", "width": 1280,
                "height": 720, "durationSeconds": 1, "previewPaths": paths,
            }
            with mock.patch.object(editor_bridge.fx_render, "render_fx", new=mock.AsyncMock(return_value=rendered)), mock.patch.object(editor_bridge.Path, "read_bytes", side_effect=OSError("missing")):
                result = await self.tools["add_media"].handler({"html": "<html></html>", "format": "frames"})
            self.assertTrue(result["is_error"])

    async def test_image_preview_delivers_fixed_media_via_relative_artifact_url(self):
        rendered = {"jobId": "test-image", "kind": "image", "width": 1280, "height": 720, "durationSeconds": 1, "fileName": "preview.png", "previewPath": "preview.png"}
        with mock.patch.object(editor_bridge.Path, "read_bytes", return_value=b"png"), mock.patch.object(editor_bridge.fx_render, "render_fx", new=mock.AsyncMock(return_value=rendered)):
            result = await self.tools["add_media"].handler({"html": "<html></html>", "format": "image"})
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["url"], "/api/agent/sessions/test-session/fx/test-image/preview.png")
        self.assertIn("fx.place", payload["next"])
        self.assertIn("preview_html", payload["next"])
        self.assertNotIn("timeline.add_html", payload["next"])
        self.assertTrue(payload["imageHandles"])

    async def test_video_delivery_requires_no_editor_public_base_url(self):
        rendered = {"jobId": "test-video", "kind": "video", "width": 1280, "height": 720, "durationSeconds": 2, "fileName": "fx.webm"}
        with mock.patch.object(editor_bridge.fx_render, "render_fx", new=mock.AsyncMock(return_value=rendered)):
            result = await self.tools["add_media"].handler({"html": "<html></html>"})
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["url"], "/api/agent/sessions/test-session/fx/test-video/fx.webm")
        self.assertIn("fx.place", payload["next"])
        self.assertIn("mode:'replace'", payload["next"])
        self.assertFalse(hasattr(editor_bridge, "_editor_base_urls"))

    async def test_live_html_preview_uses_editor_and_registers_judge_images(self):
        args = {"html": "<div>标题</div>", "params": {"title": "标题"}, "timestamps": [0, 1]}
        frames = [{"time": 0, "dataUrl": "data:image/png;base64,cG5n"}, {"time": 1, "dataUrl": "data:image/png;base64,cG5nMg=="}]
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value={"width": 640, "height": 360, "frames": frames})) as call, mock.patch.object(editor_bridge.fx_render, "render_fx", new=mock.AsyncMock()) as render:
            result = await self.tools["preview_html"].handler(args)
        call.assert_awaited_once_with("test-session", "html.preview", args)
        render.assert_not_awaited()
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["width"], 640)
        self.assertEqual(len(payload["imageHandles"]), 2)
        self.assertEqual(len(set(payload["imageHandles"])), 2)
        self.assertTrue(all(isinstance(handle, str) and handle for handle in payload["imageHandles"]))
        self.assertEqual([frame["imageHandle"] for frame in payload["frames"]], payload["imageHandles"])
        self.assertTrue(all("dataUrl" not in frame for frame in payload["frames"]))
        self.assertEqual([image["data"] for image in result["content"][1:]], ["cG5n", "cG5nMg=="])
        with mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock(return_value=(True, "PASS: true"))) as judge:
            judged = await self.tools["judge_visual"].handler({"requirement": "标题清楚", "imageHandles": payload["imageHandles"]})
        self.assertFalse(judged.get("is_error", False))
        self.assertEqual(judge.await_args.args[1], [(b"png", "image/png"), (b"png2", "image/png")])

    async def test_live_html_preview_rejects_empty_or_invalid_images(self):
        for response in [{"frames": []}, {"frames": [{"dataUrl": "https://example.com/image.png"}]}]:
            with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value=response)):
                result = await self.tools["preview_html"].handler({"html": "<div>标题</div>"})
            self.assertTrue(result["is_error"])
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock()) as call:
            result = await self.tools["preview_html"].handler({"html": " "})
        self.assertTrue(result["is_error"])
        call.assert_not_awaited()

    async def test_supply_window_passes_session_id_and_returns_only_media_handle(self):
        response = {"id": "asset", "mediaHandle": "media/m-123-" + "a" * 32 + ".webm", "url": "must-not-be-exposed", "duration": 1, "width": 640, "uploadedBytes": 5, "hasAudio": True}
        with mock.patch.object(editor_bridge, "call_editor", new=mock.AsyncMock(return_value=response)) as call:
            result = await self.tools["supply_media_window"].handler({"id": "asset", "start": 2, "end": 3})
        call.assert_awaited_once_with("test-session", "media.supply_window", {"id": "asset", "sessionId": "test-session", "start": 2, "end": 3})
        payload = json.loads(result["content"][0]["text"])
        self.assertEqual(payload["mediaHandle"], response["mediaHandle"])
        self.assertNotIn("url", payload)

    def test_pixel_tools_describe_the_live_render_path(self):
        self.assertIn("Canvas2D", self.tools["add_media"].description)
        self.assertIn("优先 code_render", self.tools["add_media"].description)
        self.assertIn("preview_html", self.tools["add_media"].description)
        self.assertIn("fx.place", self.tools["add_media"].description)
        self.assertIn("HTML 引擎", self.tools["preview_html"].description)
        self.assertIn("实时 code_render", self.tools["judge_visual"].description)


if __name__ == "__main__":
    unittest.main()
