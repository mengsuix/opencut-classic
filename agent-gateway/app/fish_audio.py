"""Fish Audio 语音合成与音色管理。模型选择固定在服务端，不暴露给编辑器。"""

import asyncio
import logging

import httpx

from . import config

logger = logging.getLogger("agent-gateway.fish-audio")

_REQUEST_TIMEOUT_SECONDS = 30
_TTS_TIMEOUT_SECONDS = 180
_CLONE_TIMEOUT_SECONDS = 120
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
    params_official = {"page_size": 30, "page_number": 1, "sort_by": "score"}
    params_cloned = {
        "self": "true",
        "page_size": 100,
        "page_number": 1,
        "sort_by": "created_at",
    }
    async with httpx.AsyncClient() as client:
        official_response, cloned_response = await asyncio.gather(
            client.get(
                f"{config.FISH_BASE_URL}/model",
                headers=_headers(),
                params=params_official,
                timeout=_REQUEST_TIMEOUT_SECONDS,
            ),
            client.get(
                f"{config.FISH_BASE_URL}/model",
                headers=_headers(),
                params=params_cloned,
                timeout=_REQUEST_TIMEOUT_SECONDS,
            ),
        )
    for response in (official_response, cloned_response):
        if response.status_code != 200:
            raise _response_error(response, action="获取音色列表")
    official = [
        _voice(item, cloned=False)
        for item in official_response.json().get("items", [])
        if item.get("type") == "tts"
    ]
    cloned = [
        _voice(item, cloned=True)
        for item in cloned_response.json().get("items", [])
        if item.get("type") == "tts"
    ]
    cloned_ids = {voice["id"] for voice in cloned}
    return {
        "official": [voice for voice in official if voice["id"] not in cloned_ids],
        "cloned": cloned,
    }


async def create_voice(
    *, title: str, audio: bytes, filename: str, content_type: str
) -> dict:
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}/model",
            headers=_headers(),
            data={
                "type": "tts",
                "title": title,
                "train_mode": "fast",
                "visibility": "private",
                "generate_sample": "false",
            },
            files={"voices": (filename, audio, content_type)},
            timeout=_CLONE_TIMEOUT_SECONDS,
        )
    if response.status_code != 201:
        raise _response_error(response, action="创建音色")
    voice = _voice(response.json(), cloned=True)
    if not voice["id"]:
        raise FishAudioError("创建音色成功，但未返回音色 ID")
    return voice


async def rename_voice(*, voice_id: str, title: str) -> dict:
    async with httpx.AsyncClient() as client:
        response = await client.patch(
            f"{config.FISH_BASE_URL}/model/{voice_id}",
            headers=_headers(),
            json={"title": title},
            timeout=_REQUEST_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="重命名音色")
    return _voice(response.json(), cloned=True)


async def delete_voice(*, voice_id: str) -> None:
    async with httpx.AsyncClient() as client:
        response = await client.delete(
            f"{config.FISH_BASE_URL}/model/{voice_id}",
            headers=_headers(),
            timeout=_REQUEST_TIMEOUT_SECONDS,
        )
    if response.status_code not in (200, 204):
        raise _response_error(response, action="删除音色")


def build_tts_text(*, text: str, direction: str = "") -> str:
    direction = direction.strip()
    return f"[{direction}]\n{text}" if direction else text


async def synthesize(
    *, text: str, reference_id: str, direction: str = "", audio_format: str = "mp3"
) -> tuple[bytes, str]:
    directed_text = build_tts_text(text=text, direction=direction)
    async with httpx.AsyncClient() as client:
        response = await _request_with_rate_limit_retry(
            client,
            "POST",
            f"{config.FISH_BASE_URL}/v1/tts",
            headers={**_headers(), "model": "s3-pro"},
            json={
                "text": directed_text,
                "reference_id": reference_id,
                "format": audio_format,
                "latency": "normal",
            },
            timeout=_TTS_TIMEOUT_SECONDS,
        )
    if response.status_code != 200:
        raise _response_error(response, action="生成配音")
    content_type = response.headers.get("content-type", "").split(";", 1)[0]
    if not content_type.startswith("audio/") or not response.content:
        raise FishAudioError("语音服务未返回有效音频")
    return response.content, content_type
