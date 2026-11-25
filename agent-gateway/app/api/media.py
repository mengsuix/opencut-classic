"""会话绑定的烘焙素材上传，渲染端按本地句柄取文件，不提供匿名下载。"""

import asyncio
import re
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Header, HTTPException, Request

from .. import config, db
from ..auth import bearer_token, resolve_user_id

router = APIRouter()

MEDIA_FILE_NAME_RE = re.compile(r"^m-(\d+)-[0-9a-f]{32}\.(?:webm|mp4)$")
MAX_UPLOAD_BYTES = 64 * 1024 * 1024
MAX_SESSION_BYTES = 256 * 1024 * 1024
MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
CONTENT_TYPE_EXTS = {"video/webm": ".webm", "video/mp4": ".mp4"}
_UPLOAD_SLOTS = asyncio.Semaphore(4)
_SAVE_LOCK = asyncio.Lock()


def _media_dir(session_id: str) -> Path:
    return config.AGENT_DATA_DIR / "media" / session_id


def _save_window(session_id: str, file_name: str, body: bytearray) -> None:
    directory = _media_dir(session_id)
    root = config.AGENT_DATA_DIR / "media"
    files = list(root.glob("*/*"))
    total = sum(path.stat().st_size for path in files if path.is_file())
    session_total = sum(path.stat().st_size for path in files if path.parent == directory and path.is_file())
    if session_total + len(body) > MAX_SESSION_BYTES or total + len(body) > MAX_TOTAL_BYTES:
        raise HTTPException(status_code=429, detail="素材窗口缓存配额已满，请稍后重试")
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / file_name
    try:
        path.write_bytes(body)
    except BaseException:
        path.unlink(missing_ok=True)
        raise


@router.post("/sessions/{session_id}/media")
async def upload_media_window(
    session_id: str, request: Request, authorization: str | None = Header(None)
):
    user_id = await resolve_user_id(bearer_token(authorization))
    owner = await db.fetchval("SELECT user_id FROM agent_sessions WHERE session_id = $1", session_id)
    if owner is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    if owner != user_id:
        raise HTTPException(status_code=403, detail="无权访问该会话")
    ext = CONTENT_TYPE_EXTS.get(request.headers.get("content-type", ""))
    if ext is None:
        raise HTTPException(status_code=415, detail="仅支持 video/webm 或 video/mp4")
    if _UPLOAD_SLOTS.locked():
        raise HTTPException(status_code=429, detail="素材上传繁忙，请稍后重试")
    async with _UPLOAD_SLOTS:
        body = bytearray()
        try:
            async with asyncio.timeout(120):
                async for chunk in request.stream():
                    if len(body) + len(chunk) > MAX_UPLOAD_BYTES:
                        raise HTTPException(status_code=413, detail="超过 64MB 上限")
                    body.extend(chunk)
        except TimeoutError:
            raise HTTPException(status_code=408, detail="素材上传超时") from None
        if not body:
            raise HTTPException(status_code=400, detail="空上传")
        file_name = f"m-{int(time.time())}-{uuid.uuid4().hex}{ext}"
        async with _SAVE_LOCK:
            save = asyncio.create_task(asyncio.to_thread(_save_window, session_id, file_name, body))
            try:
                await asyncio.shield(save)
            except asyncio.CancelledError:
                await save
                await asyncio.to_thread((_media_dir(session_id) / file_name).unlink, missing_ok=True)
                raise
    return {"mediaHandle": f"media/{file_name}", "fileName": file_name}


def cleanup_media_artifacts(max_age_seconds: float, now: float | None = None) -> int:
    root = config.AGENT_DATA_DIR / "media"
    cutoff = (now if now is not None else time.time()) - max_age_seconds
    removed = 0
    for path in root.glob("*/*"):
        match = MEDIA_FILE_NAME_RE.fullmatch(path.name)
        if not match or int(match.group(1)) >= cutoff:
            continue
        try:
            path.unlink()
            removed += 1
        except OSError:
            continue
    return removed
