"""在线配乐生成：编辑器把要求交给后端调用 WaveSpeed ace-music-v1-flash。

- POST /music  提交要求与目标时长，返回生成的音频地址与实际耗时（编辑器侧下载后入本地素材库）
"""

import logging
import time

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from .. import wavespeed
from ..auth import bearer_token, resolve_user_id

router = APIRouter()
logger = logging.getLogger("agent-gateway.music")

MAX_PROMPT_LENGTH = 1000
MIN_DURATION_SECONDS = 10
MAX_DURATION_SECONDS = 600


class MusicRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=MAX_PROMPT_LENGTH)
    duration: int = Field(60, ge=MIN_DURATION_SECONDS, le=MAX_DURATION_SECONDS)


@router.post("/music")
async def generate_music(
    req: MusicRequest, authorization: str | None = Header(None)
):
    await resolve_user_id(bearer_token(authorization))

    started = time.monotonic()
    try:
        url = await wavespeed.generate_music(
            prompt=req.prompt.strip(),
            duration=req.duration,
        )
    except wavespeed.WaveSpeedError as error:
        logger.warning(
            "配乐生成失败：duration=%s elapsed=%.1fs error=%s",
            req.duration,
            time.monotonic() - started,
            error,
        )
        raise HTTPException(status_code=502, detail=str(error)) from None

    elapsed = time.monotonic() - started
    logger.info("配乐生成完成：duration=%s elapsed=%.1fs", req.duration, elapsed)
    # elapsedSeconds 回传给编辑器再回到 agent：没有它，agent 只能凭感觉猜耗时
    return {"url": url, "elapsedSeconds": round(elapsed, 1)}
