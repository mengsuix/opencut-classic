"""在线配乐生成：编辑器把要求交给后端调用 WaveSpeed ace-music-v1-flash。

- POST /music  提交要求与目标时长，返回生成的音频地址（编辑器侧下载后入本地素材库）
"""

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from .. import wavespeed
from ..auth import bearer_token, resolve_user_id

router = APIRouter()

MAX_PROMPT_LENGTH = 1000
MAX_LYRICS_LENGTH = 3000
MIN_DURATION_SECONDS = 10
MAX_DURATION_SECONDS = 600


class MusicRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=MAX_PROMPT_LENGTH)
    duration: int = Field(60, ge=MIN_DURATION_SECONDS, le=MAX_DURATION_SECONDS)
    instrumental: bool = True
    lyrics: str | None = Field(None, max_length=MAX_LYRICS_LENGTH)


@router.post("/music")
async def generate_music(
    req: MusicRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))

    lyrics = None
    if not req.instrumental:
        lyrics = (req.lyrics or "").strip() or None

    try:
        url = await wavespeed.generate_music(
            prompt=req.prompt.strip(),
            duration=req.duration,
            lyrics=lyrics,
        )
    except wavespeed.WaveSpeedError as error:
        raise HTTPException(status_code=502, detail=str(error)) from None

    return {"url": url}
