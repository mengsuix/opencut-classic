import unittest
from types import SimpleNamespace
from unittest import mock

from app import audio_understand


class AudioUnderstandTest(unittest.IsolatedAsyncioTestCase):
    def _client(self, text):
        client = mock.MagicMock()
        client.chat.completions.create = mock.AsyncMock(
            return_value=SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content=text))]
            )
        )
        client.close = mock.AsyncMock()
        return client

    async def test_audio_request_batches_multiple_input_audio_and_text_only(self):
        client = self._client(" 样本 1：人声；样本 2：音乐。 ")
        clips = [
            {"index": 0, "start": 1.25, "end": 4.5, "audio_data": "data:audio/wav;base64,V0FW"},
            {"index": 1, "start": 6, "end": 9, "audio_data": "data:audio/wav;base64,V0FW"},
        ]
        with (
            mock.patch.object(audio_understand, "AsyncOpenAI", return_value=client),
            mock.patch.object(audio_understand.config, "QWEN_OMNI_API_KEY", "key"),
        ):
            text = await audio_understand.understand(
                clips=clips, question=" 识别语音和音乐 "
            )
        self.assertEqual(text, "样本 1：人声；样本 2：音乐。")
        request = client.chat.completions.create.await_args.kwargs
        self.assertEqual(request["model"], audio_understand.config.QWEN_OMNI_MODEL)
        self.assertEqual(request["modalities"], ["text"])
        self.assertFalse(request["stream"])
        content = request["messages"][1]["content"]
        self.assertEqual(sum(block["type"] == "input_audio" for block in content), 2)
        self.assertEqual(content[1]["input_audio"], {"data": "data:audio/wav;base64,V0FW", "format": "wav"})
        self.assertIn("1.250–4.500", content[0]["text"])
        self.assertIn("6.000–9.000", content[2]["text"])
        self.assertIn("识别语音和音乐", content[4]["text"])
        self.assertIn("逐样本", request["messages"][0]["content"])
        client.close.assert_awaited_once()

    async def test_empty_response_raises_and_closes_client(self):
        client = self._client(" ")
        with (
            mock.patch.object(audio_understand, "AsyncOpenAI", return_value=client),
            mock.patch.object(audio_understand.config, "QWEN_OMNI_API_KEY", "key"),
        ):
            with self.assertRaisesRegex(RuntimeError, "未返回任何内容"):
                await audio_understand.understand(
                    clips=[{"index": 0, "start": 0, "end": 1, "audio_data": "data:audio/wav;base64,V0FW"}]
                )
        client.close.assert_awaited_once()

    async def test_missing_api_key_fails_before_creating_client(self):
        with (
            mock.patch.object(audio_understand, "AsyncOpenAI") as openai,
            mock.patch.object(audio_understand.config, "QWEN_OMNI_API_KEY", ""),
        ):
            with self.assertRaisesRegex(RuntimeError, "DASHSCOPE_API_KEY"):
                await audio_understand.understand(
                    clips=[{"index": 0, "start": 0, "end": 1, "audio_data": "data:audio/wav;base64,V0FW"}]
                )
        openai.assert_not_called()


if __name__ == "__main__":
    unittest.main()
