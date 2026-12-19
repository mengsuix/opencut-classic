"""Agent Gateway 应用入口

注意：必须以单 worker 运行（uvicorn --workers 1）。
Claude SDK 子进程状态在内存 _sessions 字典中，多 worker 会导致会话错乱。
"""

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import config, db, fx_render
from .agent_service import agent_service
from .api.agent import router as agent_router
from .api.fx import router as fx_router
from .api.media import router as media_router
from .api.music import router as music_router
from .api.sfx import router as sfx_router
from .api.speech import router as speech_router
from .api.transcribe import router as transcribe_router
from .api.media import cleanup_media_artifacts
from .editor_bridge import editor_websocket_endpoint

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("agent-gateway")


async def _idle_cleanup_loop() -> None:
    while True:
        await asyncio.sleep(config.IDLE_CLEANUP_INTERVAL_SECONDS)
        try:
            cleaned = await agent_service.cleanup_idle_sessions(
                config.IDLE_SESSION_SECONDS
            )
            if cleaned:
                logger.info(f"空闲 session 清理完成: {cleaned} 个")
        except Exception as e:
            logger.error(f"空闲 session 清理失败: {e}")
        try:
            removed_fx = await asyncio.to_thread(
                fx_render.cleanup_fx_artifacts, config.FX_ARTIFACT_TTL_SECONDS
            )
            if removed_fx:
                logger.info(f"过期特效产物清理完成: {removed_fx} 个")
        except Exception as e:
            logger.error(f"特效产物清理失败: {e}")
        try:
            removed_media = await asyncio.to_thread(
                cleanup_media_artifacts, config.MEDIA_ARTIFACT_TTL_SECONDS
            )
            if removed_media:
                logger.info(f"过期素材窗口段清理完成: {removed_media} 个")
        except Exception as e:
            logger.error(f"素材窗口段清理失败: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if config.AUTH_MODE == "better_auth" and not config.DATABASE_URL.startswith(
        ("postgres://", "postgresql://")
    ):
        raise RuntimeError("better_auth 鉴权模式要求 DATABASE_URL 为 postgres://")
    config.AGENT_DATA_DIR.mkdir(parents=True, exist_ok=True)
    await db.init_pool()
    cleanup_task = asyncio.create_task(_idle_cleanup_loop())
    warmup_task = asyncio.create_task(fx_render.warmup_hyperframes())
    logger.info(
        f"Agent Gateway 已启动 (port={config.GATEWAY_PORT}, provider={config.AGENT_PROVIDER}, "
        f"model={config.AGENT_MODEL}, auth_mode={config.AUTH_MODE})"
    )
    yield
    cleanup_task.cancel()
    warmup_task.cancel()
    await asyncio.gather(cleanup_task, warmup_task, return_exceptions=True)
    await agent_service.close_all_sessions()
    await fx_render.close_render_processes()
    await db.close_pool()


app = FastAPI(title="OpenCut Agent Gateway", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[config.WEB_ORIGIN],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(agent_router, prefix="/api/agent")
app.include_router(fx_router, prefix="/api/agent")
app.include_router(media_router, prefix="/api/agent")
app.include_router(transcribe_router, prefix="/api/agent")
app.include_router(music_router, prefix="/api/agent")
app.include_router(sfx_router, prefix="/api/agent")
app.include_router(speech_router, prefix="/api/agent")
app.websocket("/ws/editor")(editor_websocket_endpoint)


@app.get("/health")
async def health():
    return {"status": "ok"}
