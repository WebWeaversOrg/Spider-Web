"""FastAPI application entrypoint."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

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

    # Auto-index common project dirs for RAG (background, non-blocking)
    import asyncio
    async def _auto_index():
        try:
            from agentic_hub.core.rag import RAGPipeline
            from pathlib import Path
            rag = RAGPipeline()
            home = Path.home()
            for d in ["agentic-hub/src", "project", "uwm-integration/src", "salesforce-backup"]:
                p = home / d
                if p.exists():
                    result = await rag.index_directory(p)
                    if result.get("files_indexed", 0) > 0:
                        logger.info(f"RAG indexed {d}: {result['files_indexed']} files, {result['chunks_created']} chunks")
            stats = rag.get_stats()
            logger.info(f"RAG ready: {stats['total_files']} files, {stats['total_chunks']} chunks")
        except Exception as e:
            logger.warning(f"Auto-index failed (non-fatal): {e}")
    asyncio.create_task(_auto_index())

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


@app.get("/api/config")
async def get_config():
    """Check which features are available."""
    from agentic_hub.config import get_settings
    s = get_settings()
    return {
        "has_anthropic": bool(s.anthropic_api_key),
        "has_openai": bool(s.openai_api_key),
        "mode": "full" if s.anthropic_api_key else "local-only",
    }


class KeysRequest(BaseModel):
    anthropic_key: str = ""
    openai_key: str = ""


@app.post("/api/config/keys")
async def save_keys(req: KeysRequest):
    """Save API keys to .env (first-launch setup from web UI)."""
    env_path = Path(__file__).parent.parent.parent / ".env"
    try:
        content = env_path.read_text() if env_path.exists() else ""
        import re
        if req.anthropic_key:
            if "ANTHROPIC_API_KEY=" in content:
                content = re.sub(r"ANTHROPIC_API_KEY=.*", f"ANTHROPIC_API_KEY={req.anthropic_key}", content)
            else:
                content += f"\nANTHROPIC_API_KEY={req.anthropic_key}\n"
        if req.openai_key:
            if "OPENAI_API_KEY=" in content:
                content = re.sub(r"OPENAI_API_KEY=.*", f"OPENAI_API_KEY={req.openai_key}", content)
            else:
                content += f"\nOPENAI_API_KEY={req.openai_key}\n"
        env_path.write_text(content)
        return {"status": "ok", "message": "Keys saved. Restart server to apply."}
    except Exception as e:
        return {"status": "error", "message": str(e)}


@app.get("/api/preferences")
async def get_preferences():
    from agentic_hub.core.preferences import load_prefs
    return load_prefs()


@app.post("/api/preferences")
async def save_preferences(request: Request):
    from agentic_hub.core.preferences import load_prefs, save_prefs
    body = await request.json()
    prefs = load_prefs()
    prefs.update(body)
    save_prefs(prefs)
    return {"status": "ok"}


@app.get("/api/images/{filename}")
async def serve_image(filename: str):
    """Serve generated images."""
    img_path = Path(__file__).parent.parent.parent / "data" / "images" / filename
    if img_path.exists():
        return FileResponse(img_path, media_type="image/png")
    return {"error": "not found"}


@app.get("/")
async def serve_ui():
    return FileResponse(STATIC_DIR / "index.html")
