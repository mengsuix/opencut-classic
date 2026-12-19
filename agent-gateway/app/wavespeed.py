"""WaveSpeed 语音转写（elevenlabs/scribe-v3）：提交 prediction 并轮询结果。

异步接口：POST 提交拿到 data.id 与 data.urls.get，再轮询该 URL 直到终态。
返回 data.outputs[0]，实测结构为
{ audio_duration_secs, language_code, language_probability, text, transcription_id,
  words: [{ start, end, text, type: "word"|"spacing", logprob }] }（时间单位秒）。

同一套提交/轮询也用于配乐生成（wavespeed-ai/ace-music-v1-flash）与音效生成
（elevenlabs/sound-effects-v3），见 generate_music、generate_sound_effect。
"""

import asyncio
import logging

import httpx

from . import config

logger = logging.getLogger("agent-gateway.wavespeed")

_TERMINAL_FAILURE = ("failed", "error", "cancelled", "canceled", "timeout", "deleted")
_REQUEST_TIMEOUT_SECONDS = 30


class WaveSpeedError(RuntimeError):
    """WaveSpeed 调用失败（提交被拒、任务失败或轮询超时）。"""


def _headers() -> dict[str, str]:
    if not config.WAVESPEED_API_KEY:
        raise WaveSpeedError("WAVESPEED_API_KEY 未配置")
    return {
        "Authorization": f"Bearer {config.WAVESPEED_API_KEY}",
        "Content-Type": "application/json",
    }


def _unwrap(body: dict) -> dict:
    data = body.get("data")
    return data if isinstance(data, dict) else body


def _build_payload(
    *,
    audio_url: str,
    language_code: str | None,
    secondary_language_codes: list[str] | None,
    numbers_format: str | None,
    diarize: bool,
    tag_audio_events: bool,
    keyterms: list[str] | None,
) -> dict:
    payload: dict = {
        "audio": audio_url,
        "diarize": diarize,
        # 默认关闭：音频事件标签（[笑声] 等）会混进字幕行
        "tag_audio_events": tag_audio_events,
        "keyterms": keyterms or [],
    }
    if language_code:
        payload["language_code"] = language_code
    if secondary_language_codes:
        payload["secondary_language_codes"] = secondary_language_codes
    if numbers_format:
        payload["numbers_format"] = numbers_format
    return payload


async def transcribe(
    *,
    audio_url: str,
    language_code: str | None = None,
    secondary_language_codes: list[str] | None = None,
    numbers_format: str | None = None,
    diarize: bool = False,
    tag_audio_events: bool = False,
    keyterms: list[str] | None = None,
) -> dict:
    """提交转写任务并轮询到终态，返回 outputs[0]。"""
    headers = _headers()
    payload = _build_payload(
        audio_url=audio_url,
        language_code=language_code,
        secondary_language_codes=secondary_language_codes,
        numbers_format=numbers_format,
        diarize=diarize,
        tag_audio_events=tag_audio_events,
        keyterms=keyterms,
    )
    submit_url = f"{config.WAVESPEED_BASE_URL}/{config.WAVESPEED_TRANSCRIBE_MODEL}"

    async with httpx.AsyncClient() as client:
        response = await client.post(
            submit_url, headers=headers, json=payload, timeout=_REQUEST_TIMEOUT_SECONDS
        )
        if response.status_code != 200:
            raise WaveSpeedError(
                f"提交转写任务失败（{response.status_code}）：{response.text[:300]}"
            )
        data = _unwrap(response.json())

        if data.get("status") != "completed":
            request_id = data.get("id")
            if not request_id:
                raise WaveSpeedError("提交转写任务失败：未获取到任务 ID")
            poll_url = (data.get("urls") or {}).get("get") or (
                f"{config.WAVESPEED_BASE_URL}/predictions/{request_id}/result"
            )
            data = await _poll(client, headers, poll_url)

    outputs = data.get("outputs") or []
    if not outputs or not isinstance(outputs[0], dict):
        raise WaveSpeedError("转写完成但未返回结果")
    return outputs[0]


async def _poll(
    client: httpx.AsyncClient,
    headers: dict,
    poll_url: str,
    *,
    label: str = "转写",
    timeout_seconds: float | None = None,
) -> dict:
    loop = asyncio.get_running_loop()
    timeout = timeout_seconds or config.WAVESPEED_TRANSCRIBE_TIMEOUT_SECONDS
    deadline = loop.time() + timeout
    while True:
        if loop.time() > deadline:
            raise WaveSpeedError(f"{label}任务超时（已等待 {timeout:.0f} 秒）")
        await asyncio.sleep(config.WAVESPEED_POLL_INTERVAL_SECONDS)
        try:
            response = await client.get(
                poll_url, headers=headers, timeout=_REQUEST_TIMEOUT_SECONDS
            )
        except httpx.HTTPError as error:
            logger.warning("轮询%s结果失败，重试：%s", label, error)
            continue
        if response.status_code != 200:
            logger.warning("轮询%s结果返回 %s，重试", label, response.status_code)
            continue

        data = _unwrap(response.json())
        status = data.get("status")
        if status == "completed":
            return data
        if status in _TERMINAL_FAILURE:
            raise WaveSpeedError(f"{label}任务失败：{data.get('error') or status}")


async def generate_music(*, prompt: str, duration: int) -> str:
    """提交纯器乐配乐生成任务并轮询到终态，返回音频 URL。

    不传 lyrics，模型按纯器乐生成；duration 为目标秒数（10~600）。
    """
    headers = _headers()
    payload: dict = {"prompt": prompt, "duration": duration}
    submit_url = f"{config.WAVESPEED_BASE_URL}/{config.WAVESPEED_MUSIC_MODEL}"

    async with httpx.AsyncClient() as client:
        response = await client.post(
            submit_url, headers=headers, json=payload, timeout=_REQUEST_TIMEOUT_SECONDS
        )
        if response.status_code != 200:
            raise WaveSpeedError(
                f"提交配乐任务失败（{response.status_code}）：{response.text[:300]}"
            )
        data = _unwrap(response.json())

        if data.get("status") != "completed":
            request_id = data.get("id")
            if not request_id:
                raise WaveSpeedError("提交配乐任务失败：未获取到任务 ID")
            poll_url = (data.get("urls") or {}).get("get") or (
                f"{config.WAVESPEED_BASE_URL}/predictions/{request_id}/result"
            )
            data = await _poll(
                client,
                headers,
                poll_url,
                label="配乐",
                timeout_seconds=config.WAVESPEED_MUSIC_TIMEOUT_SECONDS,
            )

    outputs = data.get("outputs") or []
    if not outputs:
        raise WaveSpeedError("配乐完成但未返回结果")
    output = outputs[0]
    if isinstance(output, str):
        return output
    if isinstance(output, dict):
        for key in ("url", "audio", "audio_url", "download_url"):
            value = output.get(key)
            if isinstance(value, str) and value:
                return value
    raise WaveSpeedError("配乐完成但未返回音频地址")


async def generate_sound_effect(
    *,
    prompt: str,
    duration: float,
    loop: bool,
    prompt_influence: float,
) -> str:
    """提交音效生成任务并轮询到终态，返回 MP3 音频 URL。"""
    headers = _headers()
    payload: dict = {
        "prompt": prompt,
        "duration": duration,
        "loop": loop,
        "prompt_influence": prompt_influence,
    }
    submit_url = f"{config.WAVESPEED_BASE_URL}/{config.WAVESPEED_SFX_MODEL}"

    async with httpx.AsyncClient() as client:
        response = await client.post(
            submit_url, headers=headers, json=payload, timeout=_REQUEST_TIMEOUT_SECONDS
        )
        if response.status_code != 200:
            raise WaveSpeedError(
                f"提交音效任务失败（{response.status_code}）：{response.text[:300]}"
            )
        data = _unwrap(response.json())

        if data.get("status") != "completed":
            request_id = data.get("id")
            if not request_id:
                raise WaveSpeedError("提交音效任务失败：未获取到任务 ID")
            poll_url = (data.get("urls") or {}).get("get") or (
                f"{config.WAVESPEED_BASE_URL}/predictions/{request_id}/result"
            )
            data = await _poll(
                client,
                headers,
                poll_url,
                label="音效",
                timeout_seconds=config.WAVESPEED_SFX_TIMEOUT_SECONDS,
            )

    outputs = data.get("outputs") or []
    if not outputs:
        raise WaveSpeedError("音效完成但未返回结果")
    output = outputs[0]
    if isinstance(output, str):
        return output
    if isinstance(output, dict):
        for key in ("url", "audio", "audio_url", "download_url"):
            value = output.get(key)
            if isinstance(value, str) and value:
                return value
    raise WaveSpeedError("音效完成但未返回音频地址")
