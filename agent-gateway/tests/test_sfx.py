import unittest
from unittest import mock

import httpx

from app import wavespeed
from app.api import sfx


class SfxTest(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def client_manager(client):
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        return manager

    async def test_submits_all_sound_effect_parameters(self):
        client = mock.Mock()
        client.post = mock.AsyncMock(return_value=httpx.Response(200, json={
            "data": {"status": "completed", "outputs": ["https://example.test/sfx.mp3"]},
        }))
        with (
            mock.patch("app.wavespeed.httpx.AsyncClient", return_value=self.client_manager(client)),
            mock.patch.object(wavespeed.config, "WAVESPEED_API_KEY", "test-key"),
        ):
            url = await wavespeed.generate_sound_effect(
                prompt="A heavy door closes", duration=1.5, loop=True, prompt_influence=0.7
            )
        self.assertEqual(url, "https://example.test/sfx.mp3")
        request = client.post.await_args
        self.assertTrue(request.args[0].endswith("/elevenlabs/sound-effects-v3"))
        self.assertEqual(request.kwargs["json"], {
            "prompt": "A heavy door closes",
            "duration": 1.5,
            "loop": True,
            "prompt_influence": 0.7,
        })

    async def test_polls_queued_sound_effect_with_dedicated_timeout(self):
        client = mock.Mock()
        client.post = mock.AsyncMock(return_value=httpx.Response(200, json={
            "data": {"id": "task-1", "status": "processing"},
        }))
        completed = {"status": "completed", "outputs": [{"url": "https://example.test/sfx.mp3"}]}
        with (
            mock.patch("app.wavespeed.httpx.AsyncClient", return_value=self.client_manager(client)),
            mock.patch.object(wavespeed.config, "WAVESPEED_API_KEY", "test-key"),
            mock.patch.object(wavespeed, "_poll", new=mock.AsyncMock(return_value=completed)) as poll,
        ):
            url = await wavespeed.generate_sound_effect(
                prompt="Rain on a window", duration=5, loop=False, prompt_influence=0.3
            )
        self.assertEqual(url, "https://example.test/sfx.mp3")
        self.assertTrue(poll.await_args.args[2].endswith("/predictions/task-1/result"))
        self.assertEqual(poll.await_args.kwargs["label"], "音效")
        self.assertEqual(
            poll.await_args.kwargs["timeout_seconds"],
            wavespeed.config.WAVESPEED_SFX_TIMEOUT_SECONDS,
        )

    async def test_endpoint_authenticates_and_returns_generation_elapsed_time(self):
        with (
            mock.patch.object(sfx, "resolve_user_id", new=mock.AsyncMock(return_value="user")),
            mock.patch.object(
                sfx.wavespeed,
                "generate_sound_effect",
                new=mock.AsyncMock(return_value="https://example.test/sfx.mp3"),
            ) as generate,
        ):
            result = await sfx.generate_sfx(
                sfx.SfxRequest(prompt="  Thunder in the distance  ", duration=2.5),
                authorization="Bearer token",
            )
        generate.assert_awaited_once_with(
            prompt="Thunder in the distance", duration=2.5, loop=False, prompt_influence=0.3
        )
        self.assertEqual(result["url"], "https://example.test/sfx.mp3")
        self.assertIsInstance(result["elapsedSeconds"], float)


if __name__ == "__main__":
    unittest.main()
