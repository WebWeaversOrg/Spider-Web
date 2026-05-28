"""Direct client for FinceptTerminal data connector scripts.

Mirrors the invocation pattern in FinceptTerminal/fincept-mcp/server.py,
but called in-process from spider.Web rather than via MCP stdio.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import sys
from pathlib import Path

logger = logging.getLogger(__name__)

SCRIPTS_DIR = Path(
    os.environ.get(
        "FINCEPT_SCRIPTS_DIR",
        str(Path.home() / "Desktop" / "Agents Downloads"
            / "FinceptTerminal" / "fincept-qt" / "scripts"),
    )
)

_INTERPRETER = os.environ.get("FINCEPT_PYTHON", sys.executable)


def _run_sync(script_path: Path, args: list[str], timeout: float) -> dict:
    """Blocking subprocess call — offloaded via asyncio.to_thread."""
    try:
        result = subprocess.run(
            [_INTERPRETER, str(script_path), *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(SCRIPTS_DIR),
            shell=False,
        )
    except subprocess.TimeoutExpired:
        return {"error": f"Script timeout: {script_path.name}"}
    except Exception as e:
        return {"error": str(e)}

    output = result.stdout.strip()
    if not output:
        return {"error": f"No output from {script_path.name}: {result.stderr.strip()[:500]}"}

    for line in reversed(output.splitlines()):
        line = line.strip()
        if line.startswith("{") or line.startswith("["):
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                continue
    return {"error": "No JSON in output", "raw": output[:1000]}


async def _run_script(script: str, args: list[str], timeout: float = 30.0) -> dict:
    script_path = SCRIPTS_DIR / script
    if not script_path.exists():
        return {"error": f"Script not found: {script_path}"}
    return await asyncio.to_thread(_run_sync, script_path, args, timeout)


async def stock_quote(symbol: str) -> dict:
    """Single quote. Returns {symbol, price, change, change_percent, volume, high, low, ...}."""
    return await _run_script("yfinance_data.py", ["quote", symbol])


async def stock_batch_quotes(symbols: list[str]) -> list[dict]:
    """Batch quotes. Returns list of {symbol, price, change, change_percent, ...}."""
    result = await _run_script("yfinance_data.py", ["batch_quotes", *symbols])
    if isinstance(result, list):
        return result
    if isinstance(result, dict) and "error" in result:
        return [result]
    return [result]


async def stock_historical(
    symbol: str, start_date: str, end_date: str, interval: str = "1d"
) -> dict:
    return await _run_script(
        "yfinance_data.py",
        ["historical", symbol, start_date, end_date, interval],
    )


async def crypto_price(coin_id: str) -> dict:
    """CoinGecko price. Returns {coin_id: {usd: N, usd_24h_change: N, ...}}."""
    return await _run_script("coingecko.py", ["price", coin_id, "usd"])


async def fred_series(series_id: str, start_date: str = "", end_date: str = "") -> dict:
    args = ["series", series_id]
    if start_date:
        args.append(start_date)
    if end_date:
        args.append(end_date)
    return await _run_script("fred_data.py", args)


async def sec_filings(ticker: str, filing_type: str = "10-K", limit: int = 5) -> dict:
    return await _run_script(
        "sec_data.py", ["filings", ticker, filing_type, str(limit)]
    )


# ── EDGAR deep analysis ─────────────────────────────────────

async def edgar_10k_sections(ticker: str, sections: str = "business,risk_factors") -> dict:
    """Extract sections from a company's latest 10-K filing."""
    tokens = [t.strip() for t in sections.split(",") if t.strip()]
    tokens = [t for t in tokens if t in _VALID_10K_SECTIONS]
    if not tokens:
        return {"error": f"No valid sections. Use: {', '.join(sorted(_VALID_10K_SECTIONS))}"}
    return await _run_script(
        "mcp/edgar/main.py", ["10k_sections", ticker, *tokens],
        timeout=60.0,
    )


async def edgar_financials(ticker: str, statement: str = "income") -> dict:
    """XBRL financial statements (income, balance, cashflow)."""
    return await _run_script(
        "mcp/edgar/main.py", ["financials", ticker, statement],
        timeout=60.0,
    )


async def edgar_insider_transactions(ticker: str, limit: int = 20) -> dict:
    """Recent insider buy/sell transactions."""
    return await _run_script(
        "mcp/edgar/main.py", ["insider_transactions", ticker, str(limit)],
        timeout=60.0,
    )


async def edgar_13f_holdings(ticker_or_cik: str, limit: int = 20) -> dict:
    """Institutional 13F holdings. Accepts ticker (AAPL) or CIK (0001067983)."""
    return await _run_script(
        "mcp/edgar/main.py", ["13f_holdings", ticker_or_cik, str(limit)],
        timeout=60.0,
    )


# ── Macro / economics ───────────────────────────────────────

async def fred_yield_curve() -> dict:
    """Current US Treasury yield curve (1M through 30Y)."""
    return await _run_script("fred_data.py", ["yield_curve"])


async def fred_mortgage_rates() -> dict:
    """Current Freddie Mac mortgage rates (30Y, 15Y, 5/1 ARM)."""
    return await _run_script("fred_data.py", ["mortgage_rates"])


async def fred_financial_stress() -> dict:
    """St. Louis Fed Financial Stress Index."""
    return await _run_script("fred_data.py", ["financial_stress"])


async def treasury_interest_rates() -> dict:
    """US Treasury daily interest rates."""
    return await _run_script("treasury_data.py", ["interest_rates"])


async def treasury_exchange_rates() -> dict:
    """US Treasury exchange rates."""
    return await _run_script("treasury_data.py", ["exchange_rates"])


async def world_bank_indicator(indicator: str, country: str = "US") -> dict:
    """World Bank development indicator (e.g. NY.GDP.MKTP.CD)."""
    return await _run_script("worldbank_data.py", ["indicator", indicator, country])


async def imf_data(dataset: str, country: str = "US") -> dict:
    """IMF International Financial Statistics dataset."""
    return await _run_script("imf_data.py", ["dataset", dataset, country])


# ── Real estate ──────────────────────────────────────────────

async def zillow_home_values(region: str, region_type: str = "metro") -> dict:
    """Zillow Home Value Index for a region."""
    return await _run_script("zillow_data.py", ["home_values", region, region_type])


async def zillow_rental(region: str, region_type: str = "metro") -> dict:
    """Zillow rental price index."""
    return await _run_script("zillow_data.py", ["rental", region, region_type])


async def hud_fair_market_rent(state: str, year: str = "2024") -> dict:
    """HUD Fair Market Rent data."""
    return await _run_script("hud_data.py", ["fair_market_rent", state, year])


# ── Technical analysis ───────────────────────────────────────

_VALID_INDICATORS = frozenset({
    "rsi", "macd", "sma_20", "sma_50", "sma_200", "ema_12", "ema_26",
    "bollinger", "atr", "obv", "stochastic", "williams_r", "adx", "cci", "mfi",
})

_VALID_10K_SECTIONS = frozenset({
    "business", "risk_factors", "mda", "financials", "properties",
    "legal_proceedings", "market_risk", "controls",
})


async def technical_indicators(symbol: str, indicators: str = "rsi,macd,sma_20") -> dict:
    """Compute technical indicators for a symbol."""
    tokens = [t.strip() for t in indicators.split(",") if t.strip()]
    tokens = [t for t in tokens if t in _VALID_INDICATORS]
    if not tokens:
        return {"error": f"No valid indicators. Use: {', '.join(sorted(_VALID_INDICATORS))}"}
    return await _run_script(
        "Analytics/technical_indicators.py",
        [symbol, *tokens],
        timeout=45.0,
    )


# ── Portfolio analytics ──────────────────────────────────────

async def quantstats_analysis(symbols: str, benchmark: str = "SPY") -> dict:
    """QuantStats portfolio analysis vs benchmark.

    symbols: comma-separated tickers with optional weights (AAPL:0.5,MSFT:0.3,GOOG:0.2)
    """
    return await _run_script(
        "Analytics/quantstats_analytics.py",
        [symbols, benchmark],
        timeout=60.0,
    )


async def risk_analysis(symbols: str, method: str = "var") -> dict:
    """Risk analytics: VaR, CVaR, stress testing.

    methods: var, cvar, stress, drawdown, correlation
    """
    return await _run_script(
        "Analytics/riskfoliolib_wrapper.py",
        [method, symbols],
        timeout=60.0,
    )
