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
