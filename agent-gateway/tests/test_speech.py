import json
import unittest
from unittest import mock

import httpx
import msgpack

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
        self.assertEqual(request.kwargs["json"]["prosody"], {"speed": 1.0})

    async def test_tts_with_timestamps_uses_latest_alignment_per_chunk(self):
        events = [
            {"audio_base64": "YQ==", "content": "Hello", "chunk_seq": 0, "chunk_audio_offset_sec": 0, "alignment": {"segments": [{"text": "Hello", "start": 0, "end": 0.4}]}},
            {"audio_base64": "Yg==", "content": "Hello there", "chunk_seq": 0, "chunk_audio_offset_sec": 0, "alignment": {"segments": [{"text": "Hello", "start": 0, "end": 0.5}, {"text": "there", "start": 0.5, "end": 1}]}},
            {"audio_base64": "Yw==", "content": "world", "chunk_seq": 1, "chunk_audio_offset_sec": 1, "alignment": {"segments": [{"text": "world", "start": 0, "end": 0.5}]}},
        ]
        body = "".join(f"event: message\ndata: {json.dumps(event)}\n\n" for event in events)
        response = httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=response)
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        with (
            mock.patch("app.fish_audio.httpx.AsyncClient", return_value=manager),
            mock.patch.object(fish_audio.config, "FISH_API_KEY", "test-key"),
        ):
            audio, content_type, timestamps = await fish_audio.synthesize_with_timestamps(
                text="Hello there world",
                reference_id="voice-1",
                audio_format="wav",
                speed=1.25,
            )
        self.assertEqual(audio, b"abc")
        self.assertEqual(content_type, "audio/wav")
        self.assertEqual(timestamps, [
            {"text": "Hello", "start": 0, "end": 0.5},
            {"text": "there", "start": 0.5, "end": 1},
            {"text": "world", "start": 1, "end": 1.5},
        ])
        request = client.request.await_args
        self.assertTrue(request.args[1].endswith("/v1/tts/stream/with-timestamp"))
        self.assertEqual(request.kwargs["json"]["prosody"], {"speed": 1.25})

    async def test_timestamp_endpoint_returns_audio_base64_and_timestamps(self):
        timestamps = [{"text": "Hello", "start": 0, "end": 0.5}]
        with (
            mock.patch.object(speech, "resolve_user_id", new=mock.AsyncMock(return_value="user")),
            mock.patch.object(
                speech.fish_audio,
                "synthesize_with_timestamps",
                new=mock.AsyncMock(return_value=(b"audio", "audio/wav", timestamps)),
            ) as synthesize,
        ):
            result = await speech.generate_speech_with_timestamps(
                speech.SpeechRequest(
                    text="Hello", referenceId="voice-1", format="wav", speed=1.5
                ),
                authorization=None,
            )
        self.assertEqual(result, {
            "audioBase64": "YXVkaW8=",
            "contentType": "audio/wav",
            "timestamps": timestamps,
        })
        self.assertEqual(synthesize.await_args.kwargs["speed"], 1.5)

    async def test_zero_shot_uses_msgpack_references_without_creating_a_voice(self):
        response = httpx.Response(200, content=b"audio", headers={"content-type": "audio/wav"})
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=response)
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        with (
            mock.patch("app.fish_audio.httpx.AsyncClient", return_value=manager),
            mock.patch.object(fish_audio.config, "FISH_API_KEY", "test-key"),
        ):
            audio, content_type = await fish_audio.synthesize_zero_shot(
                text="新文案",
                reference_audio=b"reference",
                reference_text="参考逐字稿",
                audio_format="wav",
                speed=1.5,
            )
        self.assertEqual(audio, b"audio")
        self.assertEqual(content_type, "audio/wav")
        request = client.request.await_args
        self.assertEqual(request.kwargs["headers"]["Content-Type"], "application/msgpack")
        payload = msgpack.unpackb(request.kwargs["content"], raw=False)
        self.assertNotIn("reference_id", payload)
        self.assertEqual(payload["references"], [{"audio": b"reference", "text": "参考逐字稿"}])
        self.assertEqual(payload["prosody"], {"speed": 1.5})
        self.assertTrue(request.args[1].endswith("/v1/tts"))

    async def test_zero_shot_timestamps_use_the_timestamp_endpoint(self):
        event = {"audio_base64": "YQ==", "content": "Hello", "chunk_seq": 0, "chunk_audio_offset_sec": 0, "alignment": {"segments": [{"text": "Hello", "start": 0, "end": 0.5}]}}
        body = f"event: message\ndata: {json.dumps(event)}\n\n"
        response = httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=response)
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        with (
            mock.patch("app.fish_audio.httpx.AsyncClient", return_value=manager),
            mock.patch.object(fish_audio.config, "FISH_API_KEY", "test-key"),
        ):
            audio, content_type, timestamps = await fish_audio.synthesize_zero_shot_with_timestamps(
                text="Hello",
                reference_audio=b"reference",
                reference_text="Hello",
                audio_format="wav",
            )
        self.assertEqual((audio, content_type), (b"a", "audio/wav"))
        self.assertEqual(timestamps, [{"text": "Hello", "start": 0, "end": 0.5}])
        request = client.request.await_args
        self.assertTrue(request.args[1].endswith("/v1/tts/stream/with-timestamp"))
        self.assertIn("references", msgpack.unpackb(request.kwargs["content"], raw=False))

    async def test_zero_shot_api_decodes_base64_reference_audio(self):
        with (
            mock.patch.object(speech, "resolve_user_id", new=mock.AsyncMock(return_value="user")),
            mock.patch.object(
                speech.fish_audio,
                "synthesize_zero_shot",
                new=mock.AsyncMock(return_value=(b"audio", "audio/wav")),
            ) as synthesize,
        ):
            response = await speech.generate_zero_shot_speech(
                speech.ZeroShotSpeechRequest(
                    text="新文案",
                    referenceText="参考逐字稿",
                    audioBase64="cmVmZXJlbmNl",
                    format="wav",
                ),
                authorization=None,
            )
        self.assertEqual(response.body, b"audio")
        self.assertEqual(synthesize.await_args.kwargs["reference_audio"], b"reference")
        self.assertEqual(synthesize.await_args.kwargs["reference_text"], "参考逐字稿")
    async def test_voice_design_returns_single_stateless_candidate(self):
        response = httpx.Response(200, json={
            "candidates": [{"audio_base64": "cmVmZXJlbmNl", "text": "预览文本"}]
        })
        client = mock.Mock()
        client.request = mock.AsyncMock(return_value=response)
        manager = mock.MagicMock()
        manager.__aenter__ = mock.AsyncMock(return_value=client)
        manager.__aexit__ = mock.AsyncMock(return_value=None)
        with (
            mock.patch("app.fish_audio.httpx.AsyncClient", return_value=manager),
            mock.patch.object(fish_audio.config, "FISH_API_KEY", "test-key"),
        ):
            audio, reference_text = await fish_audio.design_voice(
                instruction="轻柔温和的女声", language="zh"
            )
        self.assertEqual((audio, reference_text), (b"reference", "预览文本"))
        request = client.request.await_args
        self.assertTrue(request.args[1].endswith("/v1/voice-design"))
        self.assertEqual(request.kwargs["headers"]["model"], "voice-design-1")
        self.assertEqual(request.kwargs["json"]["n"], 1)
        self.assertEqual(request.kwargs["json"]["instruction"], "轻柔温和的女声")

    async def test_voice_description_api_chains_candidate_into_zero_shot(self):
        with (
            mock.patch.object(speech, "resolve_user_id", new=mock.AsyncMock(return_value="user")),
            mock.patch.object(
                speech.fish_audio,
                "design_voice",
                new=mock.AsyncMock(return_value=(b"reference", "预览文本")),
            ) as design,
            mock.patch.object(
                speech.fish_audio,
                "synthesize_zero_shot",
                new=mock.AsyncMock(return_value=(b"audio", "audio/wav")),
            ) as synthesize,
        ):
            response = await speech.generate_zero_shot_speech(
                speech.ZeroShotSpeechRequest(
                    text="新文案",
                    voiceDescription="轻柔温和的女声",
                    language="zh",
                    format="wav",
                ),
                authorization=None,
            )
        self.assertEqual(response.body, b"audio")
        self.assertEqual(design.await_args.kwargs["instruction"], "轻柔温和的女声")
        self.assertEqual(synthesize.await_args.kwargs["reference_audio"], b"reference")
        self.assertEqual(synthesize.await_args.kwargs["reference_text"], "预览文本")


if __name__ == "__main__":
    unittest.main()
