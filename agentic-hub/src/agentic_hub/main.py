"""FastAPI application entrypoint."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from agentic_hub.api.agents import router as agents_router
from agentic_hub.api.chat import router as chat_router
from agentic_hub.api.gamification import router as game_router
from agentic_hub.api.models import router as models_router
from agentic_hub.core.ollama_client import get_ollama

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup/shutdown lifecycle."""
    logger.info("Spider Web starting up...")

    # Verify Ollama is reachable
    ollama = get_ollama()
    try:
        models = await ollama.list_models()
        logger.info(f"Ollama connected — {len(models)} models available")
    except Exception as e:
        logger.warning(f"Ollama not reachable: {e}. Local agents will fail until Ollama is running.")

    yield

    # Cleanup
    await ollama.close()
    logger.info("Spider Web shut down.")


app = FastAPI(
    title="Spider Web",
    description="Local multi-agent AI platform with Opus orchestration — spider.BOB's web of agents",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(chat_router)
app.include_router(agents_router)
app.include_router(models_router)
app.include_router(game_router)


STATIC_DIR = Path(__file__).parent / "static"


@app.get("/health")
async def health():
    return {"status": "ok", "service": "spider-web"}


@app.get("/")
async def serve_ui():
    return FileResponse(STATIC_DIR / "index.html")
