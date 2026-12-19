"""在线音效生成：编辑器把要求交给后端调用 WaveSpeed elevenlabs/sound-effects-v3。"""

import logging
import time

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from .. import wavespeed
from ..auth import bearer_token, resolve_user_id

router = APIRouter()
logger = logging.getLogger("agent-gateway.sfx")

MAX_PROMPT_LENGTH = 450
MIN_DURATION_SECONDS = 0.5
MAX_DURATION_SECONDS = 30


class SfxRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=MAX_PROMPT_LENGTH)
    duration: float = Field(5, ge=MIN_DURATION_SECONDS, le=MAX_DURATION_SECONDS)
    loop: bool = False
    prompt_influence: float = Field(0.3, ge=0, le=1)


@router.post("/sfx")
async def generate_sfx(req: SfxRequest, authorization: str | None = Header(None)):
    await resolve_user_id(bearer_token(authorization))

    started = time.monotonic()
    try:
        url = await wavespeed.generate_sound_effect(
            prompt=req.prompt.strip(),
            duration=req.duration,
            loop=req.loop,
            prompt_influence=req.prompt_influence,
        )
    except wavespeed.WaveSpeedError as error:
        logger.warning(
            "音效生成失败：duration=%s elapsed=%.1fs error=%s",
            req.duration,
            time.monotonic() - started,
            error,
        )
        raise HTTPException(status_code=502, detail=str(error)) from None

    elapsed = time.monotonic() - started
    logger.info("音效生成完成：duration=%s elapsed=%.1fs", req.duration, elapsed)
    return {"url": url, "elapsedSeconds": round(elapsed, 1)}
