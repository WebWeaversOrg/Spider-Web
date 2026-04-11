"""Trace API — execution traces, token counts, cost tracking."""
from __future__ import annotations

from fastapi import APIRouter

from agentic_hub.core.trace import load_recent_traces, get_trace_stats

router = APIRouter(prefix="/api", tags=["traces"])


@router.get("/traces")
async def list_traces(limit: int = 50):
    """List recent execution traces."""
    traces = load_recent_traces(limit=min(limit, 200))
    # Return summary only (no full spans) for listing
    return [
        {
            "trace_id": t["trace_id"],
            "user_message": t.get("user_message", "")[:100],
            "agent": t.get("agent", ""),
            "duration_ms": t.get("duration_ms", 0),
            "total_tokens_in": t.get("total_tokens_in", 0),
            "total_tokens_out": t.get("total_tokens_out", 0),
            "total_cost_usd": t.get("total_cost_usd", 0),
            "tool_calls_count": t.get("tool_calls_count", 0),
        }
        for t in traces
    ]


@router.get("/traces/stats")
async def trace_stats():
    """Aggregated stats across all stored traces."""
    stats = get_trace_stats()

    # Include semantic cache stats
    try:
        from agentic_hub.core.semantic_cache import get_semantic_cache
        cache = await get_semantic_cache()
        stats["semantic_cache"] = cache.get_stats()
    except Exception:
        stats["semantic_cache"] = {"status": "unavailable"}

    return stats


@router.get("/traces/{trace_id}")
async def get_trace(trace_id: str):
    """Get a specific trace with full span detail."""
    traces = load_recent_traces(limit=1000)
    for t in traces:
        if t.get("trace_id") == trace_id:
            return t
    return {"error": "Trace not found"}
