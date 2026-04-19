"""Model management endpoints."""
from __future__ import annotations

import asyncio
from pathlib import Path

import yaml
from fastapi import APIRouter
from pydantic import BaseModel

from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

router = APIRouter(prefix="/api/models", tags=["models"])

MODELS_YAML = Path(__file__).parent.parent.parent.parent / "config" / "models.yaml"

# Serialize /api/models/assign's read-modify-write so overlapping POSTs
# can't drop each other's updates. Before the asyncio.to_thread split in
# PR #12 the single-threaded event loop made the whole sequence
# effectively atomic; after introducing awaits between load and save we
# need an explicit lock (Codex P1 on PR #12).
_assign_lock = asyncio.Lock()


def _load_models_yaml_sync() -> dict:
    """Blocking YAML read — call from async routes via asyncio.to_thread."""
    with open(MODELS_YAML) as f:
        return yaml.safe_load(f) or {}


def _save_models_yaml_sync(config: dict) -> None:
    """Blocking YAML write — call from async routes via asyncio.to_thread."""
    with open(MODELS_YAML, "w") as f:
        yaml.dump(config, f, default_flow_style=False, sort_keys=False)


@router.get("")
async def list_models():
    """List all locally available Ollama models."""
    ollama = get_ollama()
    models = await ollama.list_models()

    # Load agent assignments — yaml I/O is blocking; offload to a thread
    # so we don't stall the event loop while other requests are in-flight.
    try:
        config = await asyncio.to_thread(_load_models_yaml_sync)
        agent_models = {
            cfg["local_model"]: name
            for name, cfg in config.get("agents", {}).items()
        }
    except Exception:
        agent_models = {}

    return {
        "models": [
            {
                "name": m.get("name", ""),
                "size": m.get("size", 0),
                "modified_at": m.get("modified_at", ""),
                "details": m.get("details", {}),
                "assigned_to": agent_models.get(m.get("name", ""), ""),
            }
            for m in models
        ]
    }


@router.get("/running")
async def running_models():
    """Show which models are currently loaded in memory."""
    scheduler = get_gpu_scheduler()
    return await scheduler.get_status()


class HFSearchRequest(BaseModel):
    query: str
    limit: int = 10


@router.post("/search-hf")
async def search_hf(req: HFSearchRequest):
    """Search HuggingFace for GGUF models."""
    from huggingface_hub import HfApi

    api = HfApi()
    results = api.list_models(
        search=req.query,
        sort="downloads",
        limit=req.limit,
    )

    return {
        "models": [
            {
                "id": m.id,
                "downloads": m.downloads or 0,
                "tags": m.tags[:5] if m.tags else [],
            }
            for m in results
        ]
    }


class HFImportRequest(BaseModel):
    repo_id: str
    quant: str = "Q4_K_M"
    model_name: str | None = None
    max_size_gb: float = 6.0
    template: str | None = None


@router.post("/import-hf")
async def import_hf_model(req: HFImportRequest):
    """Import a GGUF model from HuggingFace (runs synchronously — may take a while)."""
    from agentic_hub.core.hf_importer import HFImporter

    importer = HFImporter()

    # Run the blocking import in a thread
    result = await asyncio.to_thread(
        importer.import_model,
        repo_id=req.repo_id,
        model_name=req.model_name,
        preferred_quant=req.quant,
        max_size_gb=req.max_size_gb,
        template_family=req.template,
    )

    return result


class AssignRequest(BaseModel):
    model: str
    agent: str


@router.post("/assign")
async def assign_model(req: AssignRequest):
    """Assign a model to an agent."""
    valid_agents = ["scholar", "automator", "oracle"]
    if req.agent not in valid_agents:
        return {"error": f"Invalid agent. Choose from: {valid_agents}"}

    try:
        # Hold the lock across the full load→mutate→save so overlapping
        # assign POSTs can't drop each other's updates.
        async with _assign_lock:
            config = await asyncio.to_thread(_load_models_yaml_sync)

            agents_cfg = config.get("agents")
            if not isinstance(agents_cfg, dict):
                agents_cfg = {}
                config["agents"] = agents_cfg
            agent_cfg = agents_cfg.get(req.agent)
            if not isinstance(agent_cfg, dict):
                agent_cfg = {}
                agents_cfg[req.agent] = agent_cfg
            old_model = agent_cfg.get("local_model", "")
            agent_cfg["local_model"] = req.model

            await asyncio.to_thread(_save_models_yaml_sync, config)

        return {
            "status": "ok",
            "agent": req.agent,
            "model": req.model,
            "previous_model": old_model,
        }
    except Exception as e:
        return {"error": str(e)}
