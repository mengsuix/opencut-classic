"""Local-only browser fixture: real bridge/render routes without LLM calls or a user database."""

import asyncio
import sys
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware

from app import auth, config, db, editor_bridge, fx_render
from app.api.fx import router as fx_router
from app.api.media import router as media_router

SESSION_ID = "fx-smoke"
PROJECT_ID = sys.argv[1]


async def owner(query, session_id):
    if query == "SELECT user_id FROM agent_sessions WHERE session_id = $1" and session_id == SESSION_ID:
        return auth.DEV_USER_ID
    return None


@asynccontextmanager
async def lifespan(app):
    with tempfile.TemporaryDirectory(prefix="opencut-fx-browser-") as directory:
        config.AUTH_MODE = "dev"
        config.AGENT_DATA_DIR = Path(directory)
        db.fetchval = owner
        app.state.sources = []
        job_id = f"fx-{int(time.time())}-12345678"
        renders = config.AGENT_DATA_DIR / "fx" / SESSION_ID / job_id / "renders"
        renders.mkdir(parents=True)
        for name, color in [("a.webm", "red"), ("b.webm", "blue")]:
            proc = await asyncio.create_subprocess_exec(
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=30:d=2",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libvpx-vp9", "-c:a", "libopus",
                "-shortest", str(renders / name),
            )
            if await proc.wait() != 0:
                raise RuntimeError("ffmpeg fixture failed")
            app.state.sources.append(f"/api/agent/sessions/{SESSION_ID}/fx/{job_id}/{name}")
        try:
            yield
        finally:
            await fx_render.close_render_processes()


app = FastAPI(lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000"], allow_methods=["*"], allow_headers=["*"])
app.include_router(fx_router, prefix="/api/agent")
app.include_router(media_router, prefix="/api/agent")
app.websocket("/ws/editor")(editor_bridge.editor_websocket_endpoint)


@app.post("/api/agent/sessions")
async def session(request: Request):
    if (await request.json()).get("project_id") != PROJECT_ID:
        raise HTTPException(403, "Only the dedicated smoke project is allowed")
    return {"session_id": SESSION_ID, "history": []}


@app.get("/__test/status")
async def status():
    return {"project": editor_bridge._editor_info.get(SESSION_ID), "sources": app.state.sources}


@app.post("/__test/command")
async def command(request: Request):
    if editor_bridge._editor_info.get(SESSION_ID, {}).get("projectId") != PROJECT_ID:
        raise HTTPException(409, "Smoke project is not connected")
    payload = await request.json()
    return await editor_bridge.call_editor(SESSION_ID, payload["command"], payload.get("args", {}))


@app.post("/__test/render")
async def render(request: Request):
    payload = await request.json()
    result = await fx_render.render_fx(SESSION_ID, **payload)
    result["url"] = f"/api/agent/sessions/{SESSION_ID}/fx/{result['jobId']}/{result['fileName']}"
    return result


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8787)
