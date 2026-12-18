import unittest
from unittest import mock

import httpx
from fastapi import HTTPException

from app import fish_audio
from app.api import speech


class SpeechTest(unittest.IsolatedAsyncioTestCase):
    def test_direction_is_prepended_to_the_original_text(self):
        self.assertEqual(
            fish_audio.build_tts_text(text="欢迎收听", direction=" warm, calm "),
            "[warm, calm]\n欢迎收听",
        )
        self.assertEqual(fish_audio.build_tts_text(text="欢迎收听"), "欢迎收听")

    async def test_rate_limit_retries_then_returns_success(self):
        responses = [
            httpx.Response(429),
            httpx.Response(429),
            httpx.Response(200, content=b"audio"),
        ]
        client = mock.Mock()
        client.request = mock.AsyncMock(side_effect=responses)
        with mock.patch("app.fish_audio.asyncio.sleep", new=mock.AsyncMock()) as sleep:
            response = await fish_audio._request_with_rate_limit_retry(
                client, "POST", "https://example.test/tts"
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(client.request.await_count, 3)
        self.assertEqual(
            [call.args[0] for call in sleep.await_args_list], [1, 2]
        )

    async def test_last_rate_limit_response_is_not_retried_forever(self):
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=httpx.Response(429))
        with mock.patch("app.fish_audio.asyncio.sleep", new=mock.AsyncMock()):
            response = await fish_audio._request_with_rate_limit_retry(
                client, "POST", "https://example.test/tts"
            )
        self.assertEqual(response.status_code, 429)
        self.assertEqual(client.request.await_count, 3)

    def test_voice_mapping_keeps_public_sample_and_clone_group(self):
        entity = {
            "_id": "voice-1",
            "title": "Narrator",
            "state": "trained",
            "languages": ["zh"],
            "samples": [{"audio": "https://example.test/sample.mp3"}],
        }
        self.assertEqual(
            fish_audio._voice(entity, cloned=False),
            {
                "id": "voice-1",
                "title": "Narrator",
                "description": "",
                "languages": ["zh"],
                "sampleUrl": "https://example.test/sample.mp3",
                "state": "trained",
                "cloned": False,
            },
        )

    async def test_tts_request_uses_server_side_model_and_quality_latency(self):
        response = httpx.Response(
            200, content=b"audio", headers={"content-type": "audio/mpeg"}
        )
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=response)
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        with (
            mock.patch("app.fish_audio.httpx.AsyncClient", return_value=manager),
            mock.patch.object(fish_audio.config, "FISH_API_KEY", "test-key"),
        ):
            audio, content_type = await fish_audio.synthesize(
                text="欢迎收听",
                reference_id="voice-1",
                direction="warm",
                audio_format="mp3",
            )
        self.assertEqual(audio, b"audio")
        self.assertEqual(content_type, "audio/mpeg")
        request = client.request.await_args
        self.assertEqual(request.kwargs["headers"]["model"], "s3-pro")
        self.assertEqual(request.kwargs["json"]["latency"], "normal")
        self.assertEqual(request.kwargs["json"]["text"], "[warm]\n欢迎收听")

    async def test_clone_requires_consent_before_reading_audio(self):
        request = mock.Mock()
        request.body = mock.AsyncMock()
        request.headers = {"content-type": "audio/mpeg"}
        with mock.patch.object(
            speech, "resolve_user_id", new=mock.AsyncMock(return_value="user")
        ):
            with self.assertRaises(HTTPException) as raised:
                await speech.create_voice(
                    request=request,
                    title="My voice",
                    filename="sample.mp3",
                    consent=False,
                    authorization=None,
                )
        self.assertEqual(raised.exception.status_code, 400)
        request.body.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
