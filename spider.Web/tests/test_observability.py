"""Tests for observability wrapper that fails open without env config."""
import asyncio
import importlib
import sys
from unittest.mock import patch


def _reload(name):
    if name in sys.modules:
        del sys.modules[name]
    return importlib.import_module(name)


def test_traced_is_noop_without_env(monkeypatch):
    """Without LANGFUSE_HOST + keys, the traced() decorator must be a passthrough."""
    monkeypatch.delenv("LANGFUSE_HOST", raising=False)
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)

    obs = _reload("agentic_hub.core.observability")

    @obs.traced("test")
    async def afunc(x):
        return x * 2

    @obs.traced("test")
    def sfunc(x):
        return x + 1

    assert asyncio.run(afunc(3)) == 6
    assert sfunc(3) == 4
    assert obs.LANGFUSE_ENABLED is False


def test_traced_decorator_wraps_async_callable(monkeypatch):
    """When Langfuse env is present, the wrapper still returns the original result."""
    monkeypatch.setenv("LANGFUSE_HOST", "http://localhost:8030")
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf-test")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf-test")

    # Stub out the langfuse client init so we don't make real network calls.
    with patch("langfuse.Langfuse") as Lf:
        obs = _reload("agentic_hub.core.observability")

        @obs.traced("chat")
        async def afunc(x):
            return x * 2

        assert asyncio.run(afunc(5)) == 10
