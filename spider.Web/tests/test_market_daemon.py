"""Tests for market_daemon._queue_signal dedup behavior."""
import json
from unittest.mock import patch

import pytest

from agentic_hub.core import market_daemon


@pytest.fixture
def isolated_intel(tmp_path, monkeypatch):
    """Redirect INTEL_DIR to a temp dir for each test."""
    monkeypatch.setattr(market_daemon, "INTEL_DIR", tmp_path)
    return tmp_path


def test_queue_signal_dedups_same_ticker_action_within_hour(isolated_intel):
    """Two signals with the same (ticker, action) within an hour should collapse to one."""
    sig1 = {"ticker": "AVAX", "action": "buy", "confidence": 75, "price": 50}
    sig2 = {"ticker": "AVAX", "action": "buy", "confidence": 80, "price": 51}

    market_daemon._queue_signal(sig1)
    market_daemon._queue_signal(sig2)

    pending = json.loads((isolated_intel / "pending_signals.json").read_text())
    assert len(pending) == 1
    # The higher-confidence signal should win
    assert pending[0]["confidence"] == 80


def test_queue_signal_keeps_distinct_actions(isolated_intel):
    """Different (ticker, action) pairs should not be dedup'd."""
    market_daemon._queue_signal({"ticker": "AVAX", "action": "buy", "confidence": 75})
    market_daemon._queue_signal({"ticker": "AVAX", "action": "sell", "confidence": 80})

    pending = json.loads((isolated_intel / "pending_signals.json").read_text())
    assert len(pending) == 2


def test_queue_signal_keeps_distinct_tickers(isolated_intel):
    market_daemon._queue_signal({"ticker": "AVAX", "action": "buy", "confidence": 75})
    market_daemon._queue_signal({"ticker": "SOL",  "action": "buy", "confidence": 75})

    pending = json.loads((isolated_intel / "pending_signals.json").read_text())
    assert len(pending) == 2


def test_queue_signal_caps_at_50(isolated_intel):
    """The 50-entry cap behavior is preserved."""
    for i in range(60):
        market_daemon._queue_signal({"ticker": f"T{i}", "action": "buy", "confidence": i})
    pending = json.loads((isolated_intel / "pending_signals.json").read_text())
    assert len(pending) == 50
