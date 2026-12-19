"""Fish Audio 官方音色列表与语音合成。模型选择固定在服务端，不暴露给编辑器。"""

import asyncio
import base64
import binascii
import json
import logging

import httpx
import msgpack

from . import config

logger = logging.getLogger("agent-gateway.fish-audio")

_REQUEST_TIMEOUT_SECONDS = 30
_TTS_TIMEOUT_SECONDS = 180
_MAX_RATE_LIMIT_RETRIES = 2


class FishAudioError(RuntimeError):
    def __init__(self, message: str, *, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def _headers() -> dict[str, str]:
    if not config.FISH_API_KEY:
        raise FishAudioError("语音服务尚未配置，请联系管理员", status_code=503)
    return {"Authorization": f"Bearer {config.FISH_API_KEY}"}


def _response_error(response: httpx.Response, *, action: str) -> FishAudioError:
    if response.status_code == 429:
        return FishAudioError("语音服务繁忙，请稍后重试", status_code=429)
    if response.status_code in (401, 403):
        return FishAudioError("语音服务鉴权失败，请联系管理员", status_code=502)

    detail = ""
    try:
        body = response.json()
        if isinstance(body, dict):
            detail = str(
                body.get("detail") or body.get("message") or body.get("reason") or ""
            )
    except ValueError:
        detail = response.text[:200]
    suffix = f"：{detail[:200]}" if detail else f"（{response.status_code}）"
    status_code = 400 if response.status_code == 400 else 502
    return FishAudioError(f"{action}失败{suffix}", status_code=status_code)


async def _request_with_rate_limit_retry(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    **kwargs,
) -> httpx.Response:
    """429 不排队且无 Retry-After，做有限指数退避；其余响应直接返回。"""
    response: httpx.Response | None = None
    for attempt in range(_MAX_RATE_LIMIT_RETRIES + 1):
        response = await client.request(method, url, **kwargs)
        if response.status_code != 429:
            return response
        if attempt < _MAX_RATE_LIMIT_RETRIES:
            delay = 2**attempt
            logger.warning("语音服务并发已满，%ss 后重试（%s/2）", delay, attempt + 1)
            await asyncio.sleep(delay)
    assert response is not None
    return response


def _voice(entity: dict, *, cloned: bool) -> dict:
    samples = entity.get("samples") or []
    sample_url = None
    if samples and isinstance(samples[0], dict):
        sample_url = samples[0].get("audio") or None
    return {
        "id": entity.get("_id") or entity.get("id"),
        "title": entity.get("title") or "未命名音色",
        "description": entity.get("description") or "",
        "languages": entity.get("languages") or [],
        "sampleUrl": sample_url,
        "state": entity.get("state") or "trained",
        "cloned": cloned,
    }


async def list_voices() -> dict:
    async with httpx.AsyncClient() as client:
        response = await client.get(
            f"{config.FISH_BASE_URL}/model",
            headers=_headers(),
            params={"page_size": 30, "page_number": 1, "sort_by": "score"},
            timeout=_REQUEST_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="获取音色列表")
    return {
        "official": [
            _voice(item, cloned=False)
            for item in response.json().get("items", [])
            if item.get("type") == "tts"
        ]
    }


def build_tts_text(*, text: str, direction: str = "") -> str:
    direction = direction.strip()
    return f"[{direction}]\n{text}" if direction else text


def _tts_payload(
    *,
    text: str,
    reference_id: str | None,
    direction: str,
    audio_format: str,
    speed: float,
) -> dict:
    return {
        "text": build_tts_text(text=text, direction=direction),
        **({"reference_id": reference_id} if reference_id else {}),
        "format": audio_format,
        "latency": "normal",
        "prosody": {"speed": speed},
    }


def _parse_timestamp_stream(body: str) -> tuple[bytes, list[dict]]:
    audio_chunks: list[bytes] = []
    snapshots: dict[int, dict] = {}
    try:
        for block in body.replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(
                line.removeprefix("data:").strip()
                for line in block.splitlines()
                if line.startswith("data:")
            )
            if not data:
                continue
            event = json.loads(data)
            audio_base64 = event.get("audio_base64")
            if isinstance(audio_base64, str) and audio_base64:
                audio_chunks.append(base64.b64decode(audio_base64, validate=True))
            if event.get("alignment") is not None:
                snapshots[int(event["chunk_seq"])] = event

        timestamps = []
        for chunk_seq in sorted(snapshots):
            event = snapshots[chunk_seq]
            offset = float(event["chunk_audio_offset_sec"])
            for segment in event["alignment"]["segments"]:
                timestamps.append({
                    "text": str(segment["text"]),
                    "start": float(segment["start"]) + offset,
                    "end": float(segment["end"]) + offset,
                })
        return b"".join(audio_chunks), timestamps
    except (ValueError, TypeError, KeyError, json.JSONDecodeError, binascii.Error) as error:
        raise FishAudioError("语音服务返回了无效的时间戳数据") from error


async def synthesize(
    *,
    text: str,
    reference_id: str,
    direction: str = "",
    audio_format: str = "mp3",
    speed: float = 1.0,
) -> tuple[bytes, str]:
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}/v1/tts",
            headers={**_headers(), "model": "s3-pro"},
            json=_tts_payload(
                text=text,
                reference_id=reference_id,
                direction=direction,
                audio_format=audio_format,
                speed=speed,
            ),
            timeout=_TTS_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="生成配音")
    content_type = response.headers.get("content-type", "").split(";", 1)[0]
    if not content_type.startswith("audio/") or not response.content:
        raise FishAudioError("语音服务未返回有效音频")
    return response.content, content_type


async def synthesize_with_timestamps(
    *,
    text: str,
    reference_id: str,
    direction: str = "",
    audio_format: str = "mp3",
    speed: float = 1.0,
) -> tuple[bytes, str, list[dict]]:
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}/v1/tts/stream/with-timestamp",
            headers={**_headers(), "model": "s3-pro"},
            json=_tts_payload(
                text=text,
                reference_id=reference_id,
                direction=direction,
                audio_format=audio_format,
                speed=speed,
            ),
            timeout=_TTS_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="生成带时间戳的配音")
    audio, timestamps = _parse_timestamp_stream(response.text)
    if not audio:
        raise FishAudioError("语音服务未返回有效音频")
    content_type = "audio/mpeg" if audio_format == "mp3" else "audio/wav"
    return audio, content_type, timestamps


async def _request_zero_shot(
    *,
    text: str,
    reference_audio: bytes,
    reference_text: str,
    direction: str,
    audio_format: str,
    speed: float,
    with_timestamps: bool,
) -> httpx.Response:
    payload = _tts_payload(
        text=text,
        reference_id=None,
        direction=direction,
        audio_format=audio_format,
        speed=speed,
    )
    payload["references"] = [{"audio": reference_audio, "text": reference_text}]
    endpoint = "/v1/tts/stream/with-timestamp" if with_timestamps else "/v1/tts"
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}{endpoint}",
            headers={
                **_headers(),
                "model": "s3-pro",
                "Content-Type": "application/msgpack",
            },
            content=msgpack.packb(payload, use_bin_type=True),
            timeout=_TTS_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="生成参考音频配音")
    return response


async def synthesize_zero_shot(
    *,
    text: str,
    reference_audio: bytes,
    reference_text: str,
    direction: str = "",
    audio_format: str = "mp3",
    speed: float = 1.0,
) -> tuple[bytes, str]:
    response = await _request_zero_shot(
        text=text,
        reference_audio=reference_audio,
        reference_text=reference_text,
        direction=direction,
        audio_format=audio_format,
        speed=speed,
        with_timestamps=False,
    )
    content_type = response.headers.get("content-type", "").split(";", 1)[0]
    if not content_type.startswith("audio/") or not response.content:
        raise FishAudioError("语音服务未返回有效音频")
    return response.content, content_type


async def synthesize_zero_shot_with_timestamps(
    *,
    text: str,
    reference_audio: bytes,
    reference_text: str,
    direction: str = "",
    audio_format: str = "mp3",
    speed: float = 1.0,
) -> tuple[bytes, str, list[dict]]:
    response = await _request_zero_shot(
        text=text,
        reference_audio=reference_audio,
        reference_text=reference_text,
        direction=direction,
        audio_format=audio_format,
        speed=speed,
        with_timestamps=True,
    )
    audio, timestamps = _parse_timestamp_stream(response.text)
    if not audio:
        raise FishAudioError("语音服务未返回有效音频")
    content_type = "audio/mpeg" if audio_format == "mp3" else "audio/wav"
    return audio, content_type, timestamps


async def design_voice(*, instruction: str, language: str | None) -> tuple[bytes, str]:
    chinese = bool(language and language.lower().startswith("zh"))
    preview_text = (
        "你好，这是一段清晰自然的声音示例，很高兴为你朗读。"
        if chinese
        else "Hello, this is a clear and natural voice sample."
    )
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}/v1/voice-design",
            headers={**_headers(), "model": "voice-design-1"},
            json={
                "instruction": instruction,
                "reference_text": preview_text,
                "language": language,
                "n": 1,
            },
            timeout=_TTS_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="设计音色")
    try:
        candidate = response.json()["candidates"][0]
        audio = base64.b64decode(candidate["audio_base64"], validate=True)
    except (ValueError, TypeError, KeyError, IndexError, binascii.Error) as error:
        raise FishAudioError("语音服务未返回有效的候选音色") from error
    if not audio:
        raise FishAudioError("语音服务未返回有效的候选音色")
    return audio, candidate.get("text") or preview_text
