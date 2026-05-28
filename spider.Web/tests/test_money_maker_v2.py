"""Tests for Money Maker v2 multi-agent debate (TradingAgents-style)."""
import asyncio
import os
from unittest.mock import AsyncMock, patch

from agentic_hub.agents import money_maker_v2 as mm2


def _make_signal():
    return {
        "ticker": "AVAX",
        "action": "buy",
        "confidence": 75,
        "price": 50.0,
        "reasoning": "momentum + airdrop catalyst",
    }


def test_v2_disabled_by_default(monkeypatch):
    monkeypatch.delenv("MONEY_MAKER_V2", raising=False)
    assert mm2.is_enabled() is False


def test_v2_enabled_via_env(monkeypatch):
    monkeypatch.setenv("MONEY_MAKER_V2", "1")
    assert mm2.is_enabled() is True


def test_personas_have_distinct_prompts():
    """The 4 personas must have non-overlapping system prompts."""
    prompts = {p: mm2.PERSONAS[p]["system"] for p in mm2.PERSONAS}
    # Each prompt must be at least 200 chars (real content, not a stub)
    for name, p in prompts.items():
        assert len(p) > 200, f"{name} prompt too short: {len(p)}"
    # Pairwise distinct
    seen = set()
    for name, p in prompts.items():
        sig = p[:50]
        assert sig not in seen, f"{name} prompt duplicates another"
        seen.add(sig)


def test_debate_signal_returns_dict_with_required_fields(monkeypatch):
    """Calling debate_signal with mocked LLM must return a final structured decision."""
    monkeypatch.setenv("MONEY_MAKER_V2", "1")

    fake_llm = AsyncMock()
    fake_llm.chat_completion = AsyncMock(return_value="STRONG BUY · size: 1%")

    result = asyncio.run(mm2.debate_signal(_make_signal(), llm=fake_llm))

    assert isinstance(result, dict)
    for k in ("ticker", "action", "confidence", "rationale", "debate"):
        assert k in result, f"missing field: {k}"
    assert result["ticker"] == "AVAX"
    # Debate dict has all 4 personas' outputs
    for persona in mm2.PERSONAS:
        assert persona in result["debate"]
