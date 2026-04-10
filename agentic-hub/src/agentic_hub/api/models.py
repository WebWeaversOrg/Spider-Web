"""Model management endpoints."""
from __future__ import annotations

from fastapi import APIRouter

from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

router = APIRouter(prefix="/api/models", tags=["models"])


@router.get("")
async def list_models():
    """List all locally available Ollama models."""
    ollama = get_ollama()
    models = await ollama.list_models()
    return {
        "models": [
            {
                "name": m.get("name", ""),
                "size": m.get("size", 0),
                "modified_at": m.get("modified_at", ""),
                "details": m.get("details", {}),
            }
            for m in models
        ]
    }


@router.get("/running")
async def running_models():
    """Show which models are currently loaded in memory."""
    scheduler = get_gpu_scheduler()
    return await scheduler.get_status()
