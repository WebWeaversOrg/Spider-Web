"""Tests for FastAPI app entrypoint behaviors that don't require a running server.

Currently covers the Sentry/GlitchTip init wiring at module import time.
"""
import importlib
import sys
from unittest.mock import patch


def _reload_main():
    """Force re-import of agentic_hub.main so module-level init runs again."""
    if "agentic_hub.main" in sys.modules:
        del sys.modules["agentic_hub.main"]
    return importlib.import_module("agentic_hub.main")


def test_sentry_init_skipped_without_dsn(monkeypatch):
    monkeypatch.delenv("SENTRY_DSN", raising=False)
    with patch("sentry_sdk.init") as init:
        _reload_main()
        init.assert_not_called()


def test_sentry_init_called_when_dsn_present(monkeypatch):
    monkeypatch.setenv("SENTRY_DSN", "http://abc@localhost:8020/1")
    with patch("sentry_sdk.init") as init:
        _reload_main()
        assert init.called
        kwargs = init.call_args.kwargs
        assert kwargs["dsn"] == "http://abc@localhost:8020/1"
        assert kwargs["send_default_pii"] is False
        # default sampling is 0.0 — opt-in via env vars
        assert kwargs["traces_sample_rate"] == 0.0


def test_sentry_init_failure_does_not_break_import(monkeypatch):
    monkeypatch.setenv("SENTRY_DSN", "http://x@localhost:8020/1")
    with patch("sentry_sdk.init", side_effect=Exception("boom")):
        # Must not raise — observability failure cannot block the API.
        mod = _reload_main()
        assert mod is not None
