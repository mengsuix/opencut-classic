"""文本转语音与声音克隆。参考音频由编辑器从既有素材直接上传。"""

import logging

import httpx
from fastapi import APIRouter, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .. import fish_audio
from ..auth import bearer_token, resolve_user_id
from ..config import FISH_CLONE_MAX_BYTES

router = APIRouter()
logger = logging.getLogger("agent-gateway.speech")

MAX_TEXT_LENGTH = 20_000
MAX_DIRECTION_LENGTH = 200
MAX_TITLE_LENGTH = 80
_ALLOWED_AUDIO_EXTENSIONS = (".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus")


class SpeechRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=MAX_TEXT_LENGTH)
    referenceId: str = Field(..., min_length=1, max_length=100)
    direction: str = Field("", max_length=MAX_DIRECTION_LENGTH)
    format: str = Field("mp3", pattern="^(mp3|wav)$")


class RenameVoiceRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=MAX_TITLE_LENGTH)


def _raise_http(error: Exception) -> None:
    if isinstance(error, fish_audio.FishAudioError):
        raise HTTPException(status_code=error.status_code, detail=str(error)) from None
    logger.warning("语音服务网络请求失败：%s", error)
    raise HTTPException(status_code=502, detail="语音服务连接失败，请稍后重试") from None


@router.get("/voices")
async def list_voices(authorization: str | None = Header(None)):
    await resolve_user_id(bearer_token(authorization))
    try:
        return await fish_audio.list_voices()
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/voices")
async def create_voice(
    request: Request,
    title: str,
    filename: str,
    consent: bool = False,
    authorization: str | None = Header(None),
):
    await resolve_user_id(bearer_token(authorization))
    title = title.strip()
    if not title or len(title) > MAX_TITLE_LENGTH:
        raise HTTPException(status_code=400, detail="音色名称不能为空，且不能超过 80 个字符")
    if not consent:
        raise HTTPException(status_code=400, detail="请确认有权使用该音频创建克隆音色")

    content_type = request.headers.get("content-type", "").split(";", 1)[0].lower()
    if not content_type.startswith("audio/") and not filename.lower().endswith(
        _ALLOWED_AUDIO_EXTENSIONS
    ):
        raise HTTPException(status_code=415, detail="请选择有效的音频素材")
    content_length = request.headers.get("content-length")
    if content_length and int(content_length) > FISH_CLONE_MAX_BYTES:
        raise HTTPException(status_code=413, detail="参考音频不能超过 25 MB")

    audio = await request.body()
    if not audio:
        raise HTTPException(status_code=400, detail="参考音频不能为空")
    if len(audio) > FISH_CLONE_MAX_BYTES:
        raise HTTPException(status_code=413, detail="参考音频不能超过 25 MB")

    try:
        return await fish_audio.create_voice(
            title=title,
            audio=audio,
            filename=filename,
            content_type=content_type or "application/octet-stream",
        )
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.patch("/voices/{voice_id}")
async def rename_voice(
    voice_id: str,
    req: RenameVoiceRequest,
    authorization: str | None = Header(None),
):
    await resolve_user_id(bearer_token(authorization))
    try:
        return await fish_audio.rename_voice(
            voice_id=voice_id, title=req.title.strip()
        )
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.delete("/voices/{voice_id}")
async def delete_voice(voice_id: str, authorization: str | None = Header(None)):
    await resolve_user_id(bearer_token(authorization))
    try:
        await fish_audio.delete_voice(voice_id=voice_id)
        return {"ok": True}
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/speech")
async def generate_speech(
    req: SpeechRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="配音文案不能为空")
    try:
        audio, content_type = await fish_audio.synthesize(
            text=text,
            reference_id=req.referenceId,
            direction=req.direction,
            audio_format=req.format,
        )
        return Response(content=audio, media_type=content_type)
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)
