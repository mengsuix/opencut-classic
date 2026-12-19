"""文本转语音：官方音色或单次参考音频，不创建云端持久音色。"""

import base64
import binascii
import logging

import httpx
from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel, Field

from .. import fish_audio
from ..auth import bearer_token, resolve_user_id
from ..config import FISH_REFERENCE_MAX_BYTES

router = APIRouter()
logger = logging.getLogger("agent-gateway.speech")

MAX_TEXT_LENGTH = 20_000
MAX_DIRECTION_LENGTH = 200


class SpeechRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=MAX_TEXT_LENGTH)
    referenceId: str = Field(..., min_length=1, max_length=100)
    direction: str = Field("", max_length=MAX_DIRECTION_LENGTH)
    format: str = Field("mp3", pattern="^(mp3|wav)$")
    speed: float = Field(1.0, ge=0.5, le=2.0)


class ZeroShotSpeechRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=MAX_TEXT_LENGTH)
    referenceText: str | None = Field(None, max_length=MAX_TEXT_LENGTH)
    audioBase64: str | None = None
    voiceDescription: str | None = Field(None, min_length=1, max_length=2000)
    language: str | None = Field("zh", max_length=35)
    direction: str = Field("", max_length=MAX_DIRECTION_LENGTH)
    format: str = Field("mp3", pattern="^(mp3|wav)$")
    speed: float = Field(1.0, ge=0.5, le=2.0)


def _raise_http(error: Exception) -> None:
    if isinstance(error, fish_audio.FishAudioError):
        raise HTTPException(status_code=error.status_code, detail=str(error)) from None
    logger.warning("语音服务网络请求失败：%s", error)
    raise HTTPException(status_code=502, detail="语音服务连接失败，请稍后重试") from None


def _validated_text(req: SpeechRequest | ZeroShotSpeechRequest) -> str:
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="配音文案不能为空")
    return text


async def _reference_audio(req: ZeroShotSpeechRequest) -> tuple[bytes, str]:
    if req.voiceDescription:
        if req.audioBase64:
            raise HTTPException(status_code=400, detail="音色描述和参考音频只能二选一")
        return await fish_audio.design_voice(
            instruction=req.voiceDescription.strip(), language=req.language
        )
    if not req.audioBase64:
        raise HTTPException(status_code=400, detail="请提供参考音频或音色描述")
    reference_text = (req.referenceText or "").strip()
    if not reference_text:
        raise HTTPException(status_code=400, detail="参考音频逐字稿不能为空")
    try:
        audio = base64.b64decode(req.audioBase64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="参考音频编码无效") from None
    if not audio:
        raise HTTPException(status_code=400, detail="参考音频不能为空")
    if len(audio) > FISH_REFERENCE_MAX_BYTES:
        raise HTTPException(status_code=413, detail="参考音频不能超过 25 MB")
    return audio, reference_text


@router.get("/voices")
async def list_voices(authorization: str | None = Header(None)):
    await resolve_user_id(bearer_token(authorization))
    try:
        return await fish_audio.list_voices()
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/speech")
async def generate_speech(
    req: SpeechRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    text = _validated_text(req)
    try:
        audio, content_type = await fish_audio.synthesize(
            text=text,
            reference_id=req.referenceId,
            direction=req.direction,
            audio_format=req.format,
            speed=req.speed,
        )
        return Response(content=audio, media_type=content_type)
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/speech/with-timestamps")
async def generate_speech_with_timestamps(
    req: SpeechRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    text = _validated_text(req)
    try:
        audio, content_type, timestamps = await fish_audio.synthesize_with_timestamps(
            text=text,
            reference_id=req.referenceId,
            direction=req.direction,
            audio_format=req.format,
            speed=req.speed,
        )
        return {
            "audioBase64": base64.b64encode(audio).decode("ascii"),
            "contentType": content_type,
            "timestamps": timestamps,
        }
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/speech/zero-shot")
async def generate_zero_shot_speech(
    req: ZeroShotSpeechRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    text = _validated_text(req)
    audio, reference_text = await _reference_audio(req)
    try:
        generated, content_type = await fish_audio.synthesize_zero_shot(
            text=text,
            reference_audio=audio,
            reference_text=reference_text,
            direction=req.direction,
            audio_format=req.format,
            speed=req.speed,
        )
        return Response(content=generated, media_type=content_type)
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)


@router.post("/speech/zero-shot/with-timestamps")
async def generate_zero_shot_speech_with_timestamps(
    req: ZeroShotSpeechRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    text = _validated_text(req)
    audio, reference_text = await _reference_audio(req)
    try:
        generated, content_type, timestamps = (
            await fish_audio.synthesize_zero_shot_with_timestamps(
                text=text,
                reference_audio=audio,
                reference_text=reference_text,
                direction=req.direction,
                audio_format=req.format,
                speed=req.speed,
            )
        )
        return {
            "audioBase64": base64.b64encode(generated).decode("ascii"),
            "contentType": content_type,
            "timestamps": timestamps,
        }
    except (fish_audio.FishAudioError, httpx.HTTPError) as error:
        _raise_http(error)
