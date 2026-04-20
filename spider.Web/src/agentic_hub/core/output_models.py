"""Structured output models for Money Maker and other agents.

Ported from FinceptTerminal's finagent_core/modules/output_models.py.
These schemas give agents machine-parseable output formats instead of
free-text, enabling the auto_execution_loop to extract signals reliably.

Usage:
    from agentic_hub.core.output_models import TradeSignal, OutputModelRegistry
    schema = OutputModelRegistry.get_schema("trade_signal")
    # Inject schema into LLM prompt for structured output
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Any

import json
import logging

logger = logging.getLogger(__name__)


# ── Enums ────────────────────────────────────────────────────


class TradeAction(str, Enum):
    BUY = "buy"
    SELL = "sell"
    HOLD = "hold"
    STRONG_BUY = "strong_buy"
    STRONG_SELL = "strong_sell"


class RiskLevel(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    VERY_HIGH = "very_high"


class TimeHorizon(str, Enum):
    INTRADAY = "intraday"
    SHORT_TERM = "short_term"
    MEDIUM_TERM = "medium_term"
    LONG_TERM = "long_term"


class Sentiment(str, Enum):
    VERY_BEARISH = "very_bearish"
    BEARISH = "bearish"
    NEUTRAL = "neutral"
    BULLISH = "bullish"
    VERY_BULLISH = "very_bullish"


# ── Models ───────────────────────────────────────────────────


@dataclass
class TradeSignal:
    """A concrete trade recommendation with entry/exit levels."""
    ticker: str = ""
    action: str = "hold"  # TradeAction value
    confidence: float = 0.0  # 0-100
    entry_price: float = 0.0
    stop_loss: float = 0.0
    take_profit: float = 0.0
    quantity: float = 0.0
    reasoning: str = ""
    time_horizon: str = "short_term"
    risk_level: str = "medium"
    account: str = "coinbase"


@dataclass
class StockAnalysis:
    """Fundamental + technical analysis of a single stock."""
    ticker: str = ""
    company_name: str = ""
    current_price: float = 0.0
    target_price: float = 0.0
    upside_pct: float = 0.0
    pe_ratio: float = 0.0
    revenue_growth: float = 0.0
    earnings_growth: float = 0.0
    rsi: float = 0.0
    macd_signal: str = ""  # bullish/bearish/neutral
    trend: str = ""
    sentiment: str = "neutral"
    summary: str = ""
    recommendation: str = "hold"
    key_risks: list[str] = field(default_factory=list)
    key_catalysts: list[str] = field(default_factory=list)


@dataclass
class RiskAssessment:
    """Portfolio risk analysis."""
    overall_risk: str = "medium"
    risk_score: float = 50.0  # 0-100
    market_risk: float = 50.0
    concentration_risk: float = 50.0
    var_1d_95: float = 0.0  # Value at Risk (95% 1-day)
    max_drawdown: float = 0.0
    sharpe_ratio: float = 0.0
    stress_scenarios: list[dict] = field(default_factory=list)
    risk_factors: list[str] = field(default_factory=list)
    mitigation_strategies: list[str] = field(default_factory=list)


@dataclass
class MarketAnalysis:
    """Broad market snapshot with signals."""
    market_name: str = ""
    level: float = 0.0
    change_pct: float = 0.0
    trend: str = ""
    sentiment: str = "neutral"
    fear_greed_index: float = 50.0
    leading_sectors: list[str] = field(default_factory=list)
    lagging_sectors: list[str] = field(default_factory=list)
    short_term_outlook: str = ""
    key_catalysts: list[str] = field(default_factory=list)


@dataclass
class ResearchReport:
    """Structured research output."""
    title: str = ""
    ticker: str = ""
    report_type: str = ""  # earnings, sector, macro, event
    executive_summary: str = ""
    key_findings: list[str] = field(default_factory=list)
    investment_thesis: str = ""
    bull_case: str = ""
    bear_case: str = ""
    recommendation: str = "hold"
    target_price: float = 0.0
    confidence: float = 0.0
    risks: list[str] = field(default_factory=list)


# ── Registry ─────────────────────────────────────────────────


class OutputModelRegistry:
    """Registry of structured output models with JSON schema generation."""

    MODELS: dict[str, type] = {
        "trade_signal": TradeSignal,
        "stock_analysis": StockAnalysis,
        "risk_assessment": RiskAssessment,
        "market_analysis": MarketAnalysis,
        "research_report": ResearchReport,
    }

    @classmethod
    def list_models(cls) -> list[str]:
        return list(cls.MODELS.keys())

    @classmethod
    def get_model(cls, name: str) -> type | None:
        return cls.MODELS.get(name)

    @classmethod
    def get_schema(cls, name: str) -> dict:
        """Get JSON schema for injecting into LLM prompts."""
        model_cls = cls.MODELS.get(name)
        if not model_cls:
            return {"error": f"Unknown model: {name}"}
        instance = model_cls()
        schema = {}
        for k, v in asdict(instance).items():
            if isinstance(v, str):
                schema[k] = "string"
            elif isinstance(v, (int, float)):
                schema[k] = "number"
            elif isinstance(v, bool):
                schema[k] = "boolean"
            elif isinstance(v, list):
                schema[k] = "array"
            else:
                schema[k] = "object"
        return schema

    @classmethod
    def get_prompt_schema(cls, name: str) -> str:
        """Get a prompt-friendly schema description for injection into LLM system prompt."""
        model_cls = cls.MODELS.get(name)
        if not model_cls:
            return ""
        instance = model_cls()
        lines = [f"Output MUST be valid JSON matching this schema:"]
        lines.append("{")
        for k, v in asdict(instance).items():
            type_hint = type(v).__name__
            if isinstance(v, list):
                type_hint = "array of strings"
            lines.append(f'  "{k}": {type_hint},')
        lines.append("}")
        return "\n".join(lines)

    @classmethod
    def validate(cls, data: dict, model_name: str) -> dict:
        """Validate and coerce data against a model schema."""
        model_cls = cls.MODELS.get(model_name)
        if not model_cls:
            return {"valid": False, "error": f"Unknown model: {model_name}"}
        try:
            instance = model_cls(**{k: v for k, v in data.items() if hasattr(model_cls, k)})
            return {"valid": True, "data": asdict(instance)}
        except Exception as e:
            return {"valid": False, "error": str(e)}
