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

    def test_preview_and_fx_placement_change_categories(self):
        self.assertEqual(editor_bridge._classify_command("html.preview", {}), "read")
        self.assertEqual(editor_bridge._classify_command("fx.place", {"mode": "overlay"}), "added")
        self.assertEqual(editor_bridge._classify_command("fx.place", {"mode": "replace"}), "modified")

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
            await self.tools["preview_html"].handler({"html": "<div>预览</div>"})
        self.originals.append("只要指针，不增加无关内容")
        with mock.patch.object(editor_bridge.visual_judge, "judge", new=mock.AsyncMock(return_value=(False, "PASS: false"))) as judge:
            result = await self.tools["judge_visual"].handler({
                "requirement": "验收装饰大圆盘，删除原声", "imageHandles": ["img-1"],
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
        self.assertEqual(payload["imageHandles"], ["img-1", "img-2"])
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
