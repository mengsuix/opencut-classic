"""Local integration harness: real Agent/bridge/render, isolated SQLite storage.

Run with the two dedicated editor project IDs as arguments. Model credentials
are inherited from the environment; no user database or production endpoints.
"""

import logging
import re
import sqlite3
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app import config, db, editor_bridge, fx_render
from app.agent_service import agent_service
from app.api.agent import router as agent_router
from app.api.fx import router as fx_router
from app.api.media import router as media_router

PROJECT_IDS = set(sys.argv[1:])
ROOT = Path(__file__).resolve().parents[2] / ".codebuddy" / "verification" / "agent-transitions"
connection = None


def execute_sql(query, args):
    values = {str(i): value for i, value in enumerate(args, 1)}
    return connection.execute(query, values)


async def execute(query, *args):
    result = execute_sql(query, args)
    connection.commit()
    return result.rowcount


async def fetch(query, *args):
    return [dict(row) for row in execute_sql(query, args).fetchall()]


async def fetchrow(query, *args):
    rows = await fetch(query, *args)
    return rows[0] if rows else None


async def fetchval(query, *args):
    row = execute_sql(query, args).fetchone()
    return row[0] if row else None


@asynccontextmanager
async def lifespan(app):
    global connection
    ROOT.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(ROOT / "sessions.sqlite")
    connection.row_factory = sqlite3.Row
    connection.executescript("""
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS agent_sessions (
          session_id TEXT PRIMARY KEY, project_id TEXT, user_id TEXT,
          created_at REAL, last_activity REAL
        );
        CREATE TABLE IF NOT EXISTS agent_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
          role TEXT, content TEXT, created_at REAL
        );
    """)
    db.execute, db.fetch, db.fetchrow, db.fetchval = execute, fetch, fetchrow, fetchval
    config.AUTH_MODE = "dev"
    config.AGENT_DATA_DIR = ROOT / "data"
    config.AGENT_DATA_DIR.mkdir(parents=True, exist_ok=True)
    try:
        yield
    finally:
        await agent_service.close_all_sessions()
        await fx_render.close_render_processes()
        connection.close()


app = FastAPI(lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000"], allow_methods=["*"], allow_headers=["*"])


@app.middleware("http")
async def dedicated_projects(request: Request, call_next):
    if request.url.path == "/api/agent/sessions" and request.method == "POST":
        if (await request.json()).get("project_id") not in PROJECT_IDS:
            return JSONResponse(
                {"detail": "Only dedicated integration projects are allowed"}, status_code=403
            )
    return await call_next(request)


app.include_router(agent_router, prefix="/api/agent")
app.include_router(fx_router, prefix="/api/agent")
app.include_router(media_router, prefix="/api/agent")
app.websocket("/ws/editor")(editor_bridge.editor_websocket_endpoint)


@app.get("/health")
async def health():
    return {"status": "ok", "test_projects": sorted(PROJECT_IDS)}


@app.get("/__test/status")
async def status():
    return {"editors": editor_bridge._editor_info, "sessions": await fetch(
        "SELECT session_id, project_id, created_at, last_activity FROM agent_sessions ORDER BY created_at"
    )}


@app.post("/__test/command")
async def command(request: Request):
    payload = await request.json()
    sid = payload["sessionId"]
    info = editor_bridge._editor_info.get(sid, {})
    if info.get("projectId") not in PROJECT_IDS:
        raise HTTPException(409, "Dedicated editor is not connected")
    return await editor_bridge.call_editor(sid, payload["command"], payload.get("args", {}))


@app.get("/__test/evidence/{session_id}")
async def evidence(session_id: str):
    row = await fetchrow("SELECT project_id FROM agent_sessions WHERE session_id=$1", session_id)
    if not row or row["project_id"] not in PROJECT_IDS or not re.fullmatch(r"[a-f0-9-]+", session_id):
        raise HTTPException(404, "Unknown test session")
    return {"history": await fetch(
        "SELECT role, content, created_at FROM agent_messages WHERE session_id=$1 ORDER BY created_at,id", session_id
    )}


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    if len(PROJECT_IDS) != 2:
        raise SystemExit("Pass exactly two dedicated project IDs")
    uvicorn.run(app, host="127.0.0.1", port=8787)
