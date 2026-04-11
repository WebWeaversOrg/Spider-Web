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
from agentic_hub.api.traces import router as traces_router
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

    # System crawl — first launch or stale profile
    try:
        from agentic_hub.core.system_profile import ensure_profile, get_system_context
        profile = ensure_profile()
        logger.info("System: %s", get_system_context())
    except Exception as e:
        logger.warning(f"System profile failed (non-fatal): {e}")

    # Verify Ollama is reachable
    ollama = get_ollama()
    try:
        models = await ollama.list_models()
        logger.info(f"Ollama connected — {len(models)} models available")
    except Exception as e:
        logger.warning(f"Ollama not reachable: {e}. Local agents will fail until Ollama is running.")

    # Pre-warm default model (non-blocking) — eliminates cold-start on first chat
    import asyncio
    async def _preload():
        try:
            from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
            config = load_models_config()
            default_model = config.get("agents", {}).get("oracle", {}).get("local_model", "huihui_ai/qwen3.5-abliterated:9b")
            scheduler = get_gpu_scheduler()
            await scheduler.ensure_model(default_model)
            logger.info(f"Pre-loaded {default_model}")
        except Exception as e:
            logger.debug(f"Pre-load failed (non-fatal): {e}")
    asyncio.create_task(_preload())

    # Auto-index common project dirs for RAG (background, non-blocking)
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

    # Start Money Maker's 24/7 research daemon
    try:
        from agentic_hub.core.market_daemon import start_daemon
        await start_daemon()
        logger.info("Money Maker research daemon started — 24/7 market intelligence active")
    except Exception as e:
        logger.warning(f"Market daemon failed to start (non-fatal): {e}")

    # Start idle research daemon — spiders work while you rest
    try:
        from agentic_hub.core.idle_daemon import start_idle_daemon
        await start_idle_daemon()
        logger.info("Idle research daemon started — spiders research your projects when idle")
    except Exception as e:
        logger.warning(f"Idle daemon failed to start (non-fatal): {e}")

    yield

    # Cleanup
    from agentic_hub.core.sandbox import get_shell
    await get_shell().close()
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
    allow_origins=["http://localhost:8420", "http://127.0.0.1:8420"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Rate limiting middleware
import time
from collections import deque
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

class RateLimitMiddleware(BaseHTTPMiddleware):
    """In-memory rate limiter per IP."""
    LIMITS = {
        "/api/chat": (30, 60),       # 30 req/min
        "/api/config": (5, 60),      # 5 req/min
        "/api/preferences": (10, 60), # 10 req/min
    }
    _buckets: dict[str, deque] = {}

    async def dispatch(self, request, call_next):
        ip = request.client.host if request.client else "unknown"
        path = request.url.path
        for prefix, (limit, window) in self.LIMITS.items():
            if path.startswith(prefix):
                key = f"{ip}:{prefix}"
                now = time.time()
                q = self._buckets.setdefault(key, deque())
                while q and now - q[0] > window:
                    q.popleft()
                if len(q) >= limit:
                    return JSONResponse(
                        {"error": "Rate limit exceeded", "retry_after": int(window - (now - q[0]))},
                        status_code=429,
                        headers={"Retry-After": str(int(window - (now - q[0])))},
                    )
                q.append(now)
                break
        return await call_next(request)

app.add_middleware(RateLimitMiddleware)

app.include_router(chat_router)
app.include_router(agents_router)
app.include_router(models_router)
app.include_router(game_router)
app.include_router(traces_router)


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
        "has_google": bool(s.google_api_key),
        "has_deepseek": bool(s.deepseek_api_key),
        "has_xai": bool(s.xai_api_key),
        "mode": "full" if s.anthropic_api_key else "local-only",
    }


class KeysRequest(BaseModel):
    anthropic_key: str = ""
    openai_key: str = ""
    google_key: str = ""
    deepseek_key: str = ""
    xai_key: str = ""


@app.post("/api/config/keys")
async def save_keys(req: KeysRequest):
    """Save API keys to .env — validates format before saving."""
    import re as _re
    # SECURITY: validate key format to prevent injection
    KEY_FORMATS = {
        "ANTHROPIC_API_KEY": (req.anthropic_key, r"^sk-ant-"),
        "OPENAI_API_KEY": (req.openai_key, r"^sk-"),
        "GOOGLE_API_KEY": (req.google_key, r"^AIza"),
        "DEEPSEEK_API_KEY": (req.deepseek_key, r"^sk-"),
        "XAI_API_KEY": (req.xai_key, r"^xai-"),
    }
    env_path = Path(__file__).parent.parent.parent / ".env"
    try:
        content = env_path.read_text() if env_path.exists() else ""
        KEY_MAP = {}
        for env_name, (key_val, pattern) in KEY_FORMATS.items():
            if key_val:
                if not _re.match(pattern, key_val):
                    return {"status": "error", "message": f"Invalid format for {env_name}"}
                if not _re.match(r"^[A-Za-z0-9_\-]+$", key_val):
                    return {"status": "error", "message": f"Invalid characters in {env_name}"}
                KEY_MAP[env_name] = key_val
        for env_name, key_val in KEY_MAP.items():
            if key_val:
                if f"{env_name}=" in content:
                    content = re.sub(rf"{env_name}=.*", f"{env_name}={key_val}", content)
                else:
                    content += f"\n{env_name}={key_val}\n"
        env_path.write_text(content)
        saved = sum(1 for v in KEY_MAP.values() if v)
        return {"status": "ok", "message": f"{saved} key(s) saved. Restart server to apply."}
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
    """Serve generated images — path traversal protected."""
    from fastapi import HTTPException
    base = (Path(__file__).parent.parent.parent / "data" / "images").resolve()
    img_path = (base / filename).resolve()
    if not img_path.is_relative_to(base) or not img_path.exists():
        raise HTTPException(status_code=403, detail="Forbidden")
    suffix = img_path.suffix.lower().lstrip(".")
    media = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
             "gif": "image/gif", "webp": "image/webp"}.get(suffix, "application/octet-stream")
    return FileResponse(img_path, media_type=media)


@app.get("/")
async def serve_ui():
    return FileResponse(STATIC_DIR / "index.html")
