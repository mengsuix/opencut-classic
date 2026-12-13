"""在线语音转写：编辑器直传 COS 后，把对象 key 交给后端调用 WaveSpeed scribe-v3。

- GET  /cos-credential  签发限定 opencut-stt/ 前缀的 STS 临时密钥，供编辑器直传
- POST /transcribe      用永久密钥把 key 签成预签名 GET，提交 WaveSpeed 并轮询到终态
"""

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from .. import config, cos_service, wavespeed
from ..auth import bearer_token, resolve_user_id

router = APIRouter()

MAX_SECONDARY_LANGUAGE_CODES = 100
MAX_KEYTERMS = 100
MAX_KEYTERM_LENGTH = 50


class TranscribeRequest(BaseModel):
    audio_key: str = Field(..., min_length=1)
    language_code: str | None = None
    secondary_language_codes: list[str] = Field(default_factory=list)
    numbers_format: str | None = None
    diarize: bool = False
    tag_audio_events: bool = False
    keyterms: list[str] = Field(default_factory=list)


def _validated_audio_key(audio_key: str) -> str:
    """只允许本服务签发前缀下的对象，避免借预签名读取桶内其他路径。"""
    prefix = f"{config.COS_TRANSCRIBE_PREFIX}/"
    if not audio_key.startswith(prefix) or ".." in audio_key:
        raise HTTPException(status_code=400, detail="音频 key 不在允许的前缀下")
    return audio_key


@router.get("/cos-credential")
async def get_cos_credential(authorization: str | None = Header(None)):
    await resolve_user_id(bearer_token(authorization))
    try:
        credential = cos_service.get_upload_credential()
    except ValueError as error:
        raise HTTPException(status_code=500, detail=str(error)) from None
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"获取 COS 临时密钥失败: {error}") from None
    return {
        "credentials": credential["credentials"],
        "startTime": credential["startTime"],
        "expiredTime": credential["expiredTime"],
        "bucket": config.COS_BUCKET,
        "region": config.COS_REGION,
        "prefix": config.COS_TRANSCRIBE_PREFIX,
    }


@router.post("/transcribe")
async def transcribe(
    req: TranscribeRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))
    if len(req.secondary_language_codes) > MAX_SECONDARY_LANGUAGE_CODES:
        raise HTTPException(status_code=400, detail="secondary_language_codes 最多 100 个")
    if len(req.keyterms) > MAX_KEYTERMS:
        raise HTTPException(status_code=400, detail="keyterms 最多 100 条")
    if any(len(term) >= MAX_KEYTERM_LENGTH for term in req.keyterms):
        raise HTTPException(status_code=400, detail="单个 keyterm 不能超过 50 字符")
    if req.numbers_format is not None and req.numbers_format not in ("digits", "words"):
        raise HTTPException(status_code=400, detail="numbers_format 只能是 digits 或 words")

    audio_key = _validated_audio_key(req.audio_key)
    try:
        audio_url = cos_service.get_presigned_url(audio_key)
    except ValueError as error:
        raise HTTPException(status_code=500, detail=str(error)) from None

    try:
        result = await wavespeed.transcribe(
            audio_url=audio_url,
            language_code=req.language_code,
            secondary_language_codes=req.secondary_language_codes,
            numbers_format=req.numbers_format,
            diarize=req.diarize,
            tag_audio_events=req.tag_audio_events,
            keyterms=req.keyterms,
        )
    except wavespeed.WaveSpeedError as error:
        raise HTTPException(status_code=502, detail=str(error)) from None

    return {
        "text": result.get("text", ""),
        "language_code": result.get("language_code"),
        "audio_duration_secs": result.get("audio_duration_secs"),
        "words": result.get("words") or [],
    }
