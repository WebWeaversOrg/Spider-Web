"""Market Research Daemon — 24/7 background intelligence gathering.

Runs as a background asyncio task when the server starts.
Research spiders continuously fetch market data, analyze trends,
and store findings to disk. Money Maker reads this pre-fetched
intel instantly when the user asks — no delay.

Cycle: fetch raw data → spider analyzes → store findings → sleep → repeat
"""
from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import logging
import os
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
import tempfile

logger = logging.getLogger(__name__)


def atomic_write(path: Path, content: str) -> None:
    """Atomic write via temp file + os.replace. Inlined because the
    fs_safety module referenced on the web branch is not yet shipped
    (broken import on both sides of PR #23). Swap for
    agentic_hub.core.fs_safety.atomic_write once that module lands.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

# Shared lock: prevents model-swapping race between deep_analysis and auto_execution
_inference_lock = asyncio.Lock()

# Daemon uptime tracking (for achievement: cron_overlord)
_daemon_started_at: float = 0.0

# Dedup: suppress literal repeats (same ticker+action+price+stop+target)
# Different order params = new signal = always notify
_recent_signals: dict[str, bool] = {}
_recent_signals_ts: dict[str, float] = {}
DEDUP_WINDOW = 1800  # 30 min cooldown on exact duplicates

DATA_DIR = Path(__file__).parent.parent.parent.parent / "data"
INTEL_DIR = DATA_DIR / "market_intel"
STATE_DIR = INTEL_DIR / "_state"
LOCK_FILE = DATA_DIR / ".spider-daemon.lock"

# Cross-process daemon lock — prevents duplicate spawns from API + standalone services
_daemon_lock_fd: int | None = None       # held open for process lifetime
_daemon_is_owner: bool = False           # True only in the process that won the lock

# Research intervals (seconds)
MARKET_INTERVAL = 300     # 5 min — stock/crypto prices
DEEP_INTERVAL = 300       # runs after every market data fetch (same cadence)


def _ensure_dirs():
    INTEL_DIR.mkdir(parents=True, exist_ok=True)
    STATE_DIR.mkdir(parents=True, exist_ok=True)


def _try_acquire_daemon_lock() -> bool:
    """Try to acquire the cross-process daemon lock (non-blocking).

    Returns True if this process now owns the lock (and should spawn loops).
    Returns False if another process already holds it (skip spawning).
    The lock fd is kept open in _daemon_lock_fd for the process lifetime.
    """
    global _daemon_lock_fd, _daemon_is_owner

    _ensure_dirs()
    try:
        fd = os.open(str(LOCK_FILE), os.O_WRONLY | os.O_CREAT, 0o644)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, OSError):
            os.close(fd)
            return False

        # Won the lock — write our PID for diagnostics
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, f"{os.getpid()}\n".encode())
        _daemon_lock_fd = fd
        _daemon_is_owner = True
        return True
    except Exception as e:
        logger.error("Daemon lock acquisition failed: %s", e)
        return False


def is_daemon_running() -> bool:
    """Check if the market daemon is running (in this or another process)."""
    if _daemon_is_owner:
        return True
    if not LOCK_FILE.exists():
        return False
    try:
        fd = os.open(str(LOCK_FILE), os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            return False  # Nobody held it
        except (BlockingIOError, OSError):
            os.close(fd)
            return True  # Another process holds it
    except Exception:
        return False


def get_daemon_owner_pid() -> int | None:
    """Read the PID from the lock file (best-effort, for diagnostics)."""
    try:
        content = LOCK_FILE.read_text().strip()
        return int(content) if content.isdigit() else None
    except Exception:
        return None


def get_daemon_uptime_hours() -> float:
    """Return how long the market daemon has been running, in hours."""
    if _daemon_started_at > 0.0:
        return (time.time() - _daemon_started_at) / 3600
    # Fallback: check lock file mtime (written when the owner started)
    try:
        if LOCK_FILE.exists():
            mtime = LOCK_FILE.stat().st_mtime
            if mtime > 0:
                return (time.time() - mtime) / 3600
    except Exception:
        pass
    return 0.0


def _save_intel(category: str, data: dict):
    """Save research findings to disk."""
    _ensure_dirs()
    filepath = INTEL_DIR / f"{category}.json"
    # Keep history — append to a rolling log
    history_file = INTEL_DIR / f"{category}_history.jsonl"

    # Current snapshot
    data["timestamp"] = datetime.now().isoformat()
    atomic_write(filepath, json.dumps(data, indent=2, default=str))

    # Append to rolling history
    with open(history_file, "a") as f:
        f.write(json.dumps(data, default=str) + "\n")

    # Trim history
    try:
        lines = history_file.read_text().strip().split("\n")
        if len(lines) > 200:
            atomic_write(history_file, "\n".join(lines[-200:]) + "\n")
    except Exception as e:
        logger.warning("History trim failed for %s: %s", category, e)


_http_client: "httpx.AsyncClient | None" = None

def _is_public_http_url(url: str) -> bool:
    """Basic SSRF guard for daemon-configured sources."""
    try:
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https"):
            return False
        host = (parsed.hostname or "").lower().strip()
        if not host:
            return False
        if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".local"):
            return False
        # Block literal private IPs (DNS rebinding is out of scope here).
        try:
            import ipaddress
            ip = ipaddress.ip_address(host)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                return False
        except ValueError:
            pass
        return True
    except Exception:
        return False

async def _fetch_url(url: str, timeout: int = 15) -> str:
    """Fetch URL with httpx — no shell, no subprocess, no SSRF vector."""
    global _http_client
    import httpx
    if _http_client is None:
        _http_client = httpx.AsyncClient(timeout=timeout, follow_redirects=True)
    try:
        if not _is_public_http_url(url):
            return "Error: blocked_url"
        resp = await _http_client.get(url)
        return resp.text
    except Exception as e:
        return f"Error: {e}"


    # _fetch_cmd removed — all HTTP calls now use _fetch_url (httpx, no shell)


async def _fetch_stock_prices() -> dict:
    """Fetch current prices for major indices and watchlist."""
    symbols = ["SPY", "QQQ", "DIA", "IWM", "VTI",  # indices
               "AAPL", "MSFT", "NVDA", "GOOGL", "AMZN", "META", "TSLA",  # big tech
               "VYM", "SCHD", "JEPI", "O", "AGNC",  # dividends
               ]

    # Load user's watchlist and positions (with ticker validation)
    import re as _re
    TICKER_RE = _re.compile(r"^[A-Z0-9._-]{1,10}$")
    portfolio_file = DATA_DIR / "portfolio.json"
    if portfolio_file.exists():
        try:
            portfolio = json.loads(portfolio_file.read_text())
            for acct in portfolio.get("accounts", {}).values():
                for pos in acct.get("positions", []):
                    ticker = pos.get("ticker", "").upper()
                    if ticker and TICKER_RE.match(ticker) and ticker not in symbols:
                        symbols.append(ticker)
            for w in portfolio.get("watchlist", []):
                ticker = w.get("ticker", "").upper()
                if ticker and TICKER_RE.match(ticker) and ticker not in symbols:
                    symbols.append(ticker)
        except Exception:
            pass

    prices = {}
    # Batch fetch via fincept yfinance connector
    from agentic_hub.core import fincept_client
    quotes = await fincept_client.stock_batch_quotes(symbols[:30])

    for q in quotes:
        if not isinstance(q, dict) or "error" in q:
            if isinstance(q, dict):
                logger.warning("Stock batch fetch error: %s", q.get("error"))
            continue
        sym = q.get("symbol", "")
        if sym:
            prices[sym] = {
                "price": q.get("price", 0),
                "change": q.get("change", 0),
                "change_pct": q.get("change_percent", 0),
                "high": q.get("high", 0),
                "low": q.get("low", 0),
                "volume": q.get("volume", 0),
            }

    return prices


async def _fetch_crypto_prices() -> dict:
    """Fetch crypto prices from CoinGecko (httpx, no shell)."""
    raw = await _fetch_url(
        "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,cardano,dogecoin,chainlink,avalanche-2,polkadot,polygon-ecosystem-token,uniswap&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true&include_market_cap=true"
    )
    try:
        return json.loads(raw)
    except Exception:
        return {}


async def _fetch_fear_greed() -> dict:
    """Fetch crypto fear & greed index (httpx, no shell)."""
    raw = await _fetch_url("https://api.alternative.me/fng/?limit=1")
    try:
        data = json.loads(raw)
        entry = data.get("data", [{}])[0]
        return {"value": entry.get("value"), "label": entry.get("value_classification")}
    except Exception:
        return {}


async def market_data_loop():
    """Continuously fetch raw market data (every 5 min)."""
    logger.info("Market data daemon started — fetching every %ds", MARKET_INTERVAL)
    while True:
        try:
            stocks = await _fetch_stock_prices()
            crypto = await _fetch_crypto_prices()
            fng = await _fetch_fear_greed()

            intel = {
                "stocks": stocks,
                "crypto": crypto,
                "fear_greed": fng,
                "market_open": _is_market_open(),
            }
            _save_intel("market_data", intel)

            stock_count = len(stocks)
            crypto_count = len(crypto)
            logger.info(f"Market data updated: {stock_count} stocks, {crypto_count} crypto")

            # Pipeline: data → analyze → extract signals → notify (real-time)
            intel["timestamp"] = datetime.now().isoformat()
            await _run_analysis_pipeline(intel)

        except Exception as e:
            logger.error(f"Market data pipeline error: {e}")

        await asyncio.sleep(MARKET_INTERVAL)


async def _run_analysis_pipeline(market_data: dict):
    """Real-time pipeline: analyze fresh data → extract signals → notify immediately."""
    try:
        from agentic_hub.config import get_settings, load_models_config
        from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
        from agentic_hub.core.ollama_client import get_ollama

        config = load_models_config()
        mm_cfg = config.get("money_maker", {})
        markets_model = mm_cfg.get("research_spiders", {}).get("markets", {}).get("model", "qwen-fast")
        settings = get_settings()

        # ── Phase 1: Deep analysis ────────────────────────────
        stock_summary = ""
        for sym, d in list(market_data.get("stocks", {}).items())[:15]:
            pct = d.get("change_pct", 0)
            arrow = "🟢" if pct > 0 else "🔴" if pct < 0 else "⚪"
            stock_summary += f"  {arrow} {sym}: ${d.get('price', 0):.2f} ({pct:+.2f}%)\n"

        crypto_summary = ""
        for coin, d in market_data.get("crypto", {}).items():
            pct = d.get("usd_24h_change", 0)
            arrow = "🟢" if pct > 0 else "🔴"
            crypto_summary += f"  {arrow} {coin}: ${d.get('usd', 0):,.2f} ({pct:+.1f}%)\n"

        fng = market_data.get("fear_greed", {})
        fng_text = f"Fear & Greed: {fng.get('value', '?')} ({fng.get('label', '?')})" if fng else ""

        async with _inference_lock:
            scheduler = get_gpu_scheduler()
            await scheduler.ensure_model(markets_model)
            ollama = get_ollama()

            analysis = await ollama.chat_stream_collect(
                model=markets_model,
                messages=[
                    {"role": "system", "content": (
                        "You are a financial research analyst. Analyze the current market data below. "
                        "Provide: (1) Market sentiment summary, (2) Top 3 opportunities, (3) Top 3 risks, "
                        "(4) Sector rotation signals, (5) Crypto market cycle position. "
                        "Be specific. Use the actual numbers. No disclaimers."
                    )},
                    {"role": "user", "content": (
                        f"CURRENT MARKET DATA ({market_data.get('timestamp', 'now')}):\n\n"
                        f"STOCKS:\n{stock_summary}\n"
                        f"CRYPTO:\n{crypto_summary}\n"
                        f"{fng_text}\n"
                        f"Market {'OPEN' if market_data.get('market_open') else 'CLOSED'}"
                    )},
                ],
                keep_alive=settings.model_keep_alive,
            )

        # Guard: ollama.chat must return a string
        if not isinstance(analysis, str) or not analysis.strip():
            logger.warning("Deep analysis returned empty or non-string result")
            return

        _save_intel("deep_analysis", {
            "analysis": analysis,
            "based_on": market_data.get("timestamp", ""),
        })
        logger.info("Deep analysis updated — extracting signals...")

        # ── Phase 2: Signal extraction (lock released — phase 2 acquires independently)
        await _extract_and_notify_signals(analysis, mm_cfg, settings)

    except Exception as e:
        import traceback
        logger.error(f"Analysis pipeline error: {e}\n{traceback.format_exc()}")


async def _extract_and_notify_signals(analysis_text: str, mm_cfg: dict, settings):
    """Extract trade signals from analysis and notify immediately."""
    if not isinstance(analysis_text, str) or not analysis_text.strip():
        return

    from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
    from agentic_hub.core.ollama_client import get_ollama

    model = mm_cfg.get("model", "deepseek-r1:7b")

    # Load spider intel for richer context
    spider_context = ""
    spider_sources = []
    for f in sorted(INTEL_DIR.glob("*.json")):
        if f.name in ("market_data.json", "deep_analysis.json"):
            continue
        try:
            d = json.loads(f.read_text())
            summary = d.get("summary", "")
            if summary:
                name = d.get("display_name", f.stem)
                spider_context += f"\n[{name}]: {summary[:500]}\n"
                spider_sources.append(name)
        except Exception:
            pass

    sources_used = [f"Deep Analysis ({datetime.now().isoformat(timespec='minutes')})"]
    if spider_sources:
        sources_used.extend(spider_sources)
    sources_used.append("CoinGecko + yFinance (live quotes)")

    async with _inference_lock:
        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(model)
        ollama = get_ollama()

        signal_extraction = await ollama.chat_stream_collect(
            model=model,
            messages=[
                {"role": "system", "content": (
                    "You are Money Maker's execution engine. Extract actionable trade signals "
                    "from the research below. Output ONLY valid JSON — an array of signals. "
                    "Each signal must match this schema:\n"
                    '{"ticker": "BTC", "action": "buy"|"sell", "confidence": 0-100, '
                    '"entry_price": 74000.0, "stop_loss": 71000.0, "take_profit": 80000.0, '
                    '"quantity": 0.001, "reasoning": "why this trade", '
                    '"time_horizon": "short_term"|"medium_term", '
                    '"risk_level": "low"|"medium"|"high", '
                    '"account": "coinbase"|"webull_brokerage"}\n'
                    "Only include signals with confidence >= 75. "
                    "Only include tickers tradeable on Coinbase (crypto) or Webull (stocks). "
                    "If no signals meet the bar, return []. Raw JSON only, no markdown."
                )},
                {"role": "user", "content": (
                    f"DEEP ANALYSIS:\n{analysis_text[:5000]}\n\n"
                    f"SPIDER INTEL:\n{spider_context[:5000]}"
                )},
            ],
            keep_alive=settings.model_keep_alive,
        )

    # Parse signals
    signals = []
    try:
        text = signal_extraction.strip()
        start = text.find("[")
        end = text.rfind("]") + 1
        if start >= 0 and end > start:
            signals = json.loads(text[start:end])
    except (json.JSONDecodeError, ValueError):
        logger.debug("No valid signals extracted from analysis")

    if not signals:
        logger.info("No signals met the confidence bar this cycle")
        return

    logger.info("Real-time: %d signals extracted, processing...", len(signals))

    exec_mode = mm_cfg.get("auto_execute", "approve")

    for sig in signals[:3]:
        if not isinstance(sig, dict):
            continue
        confidence = sig.get("confidence", 0)
        if confidence < 75:
            continue

        ticker = sig.get("ticker", "").upper()
        action = sig.get("action", "").lower()
        price = float(sig.get("entry_price") or sig.get("price", 0))
        stop_loss = float(sig.get("stop_loss", 0))
        account = sig.get("account", "coinbase")

        if not ticker or not action or not price:
            continue

        # Validate price against live data
        from agentic_hub.core import fincept_client as _fc
        try:
            live = await _fc.stock_quote(ticker)
            live_price = live.get("price", 0) if isinstance(live, dict) else 0
            if live_price > 0 and abs(price - live_price) / live_price > 0.10:
                logger.warning(
                    "Real-time: LLM price $%.2f deviates >10%% from live $%.2f for %s — skipping",
                    price, live_price, ticker,
                )
                continue
            if live_price > 0:
                price = live_price
        except Exception:
            pass

        sig["price"] = price
        sig["sources"] = sources_used
        sig["signal_id"] = f"{ticker}_{action}_{int(time.time())}"

        # Dedup: only suppress if it's a literal repeat (same ticker+action+price+stop+target)
        # Different price/stop/target = different order = send the notification
        dedup_key = f"{ticker}_{action}_{price:.2f}_{stop_loss:.2f}_{float(sig.get('take_profit', 0)):.2f}"
        now = time.time()

        # Clean expired entries
        expired = [k for k, ts in _recent_signals_ts.items() if now - ts > DEDUP_WINDOW]
        for k in expired:
            _recent_signals.pop(k, None)
            _recent_signals_ts.pop(k, None)

        if dedup_key in _recent_signals:
            logger.info("Dedup: exact repeat %s — skipping", dedup_key)
            continue

        _recent_signals[dedup_key] = True
        _recent_signals_ts[dedup_key] = now

        if exec_mode == "off":
            _queue_signal(sig)
            logger.info("Signal queued (mode=off): %s %s @ $%.2f", action, ticker, price)
            continue

        if exec_mode == "approve":
            _queue_signal(sig)
            await _notify_signal(sig)
            logger.info("Signal queued for approval: %s %s @ $%.2f (%d%%)",
                        action, ticker, price, confidence)
            continue

        # exec_mode == "full" — execute
        from agentic_hub.core.trading.tools import TradeTool
        trade_tool = TradeTool()
        portfolio_value = await trade_tool._get_portfolio_value()

        if portfolio_value <= 0:
            logger.warning("Real-time: portfolio value is $0 — refusing to trade")
            break

        risk_per_share = abs(price - stop_loss) if stop_loss else price * 0.05
        position_risk = portfolio_value * 0.02
        quantity = position_risk / risk_per_share if risk_per_share > 0 else 0

        if quantity <= 0 or price * quantity > portfolio_value * 0.05:
            logger.info("Real-time: %s %s skipped — position too large", action, ticker)
            continue

        if account == "coinbase":
            quantity = round(quantity, 6)
        else:
            quantity = max(1, int(quantity))

        sig["quantity"] = quantity

        logger.info(
            "AUTO-EXECUTING: %s %s %s @ $%.2f (confidence: %d%%, stop: $%.2f)",
            action, quantity, ticker, price, confidence, stop_loss,
        )

        result = await trade_tool.execute(
            account=account,
            action=action,
            ticker=ticker,
            quantity=quantity,
            price=price,
            order_type="market",
            strategy="auto_signal",
            reason=sig.get("reasoning", "Auto-generated signal"),
            stop_loss=stop_loss,
        )

        exec_log = {
            "timestamp": datetime.now().isoformat(),
            "signal": sig,
            "quantity": quantity,
            "executed": result.success,
            "result": result.output[:500],
            "error": result.error,
        }
        _save_intel("auto_executions", exec_log)

        if result.success and action == "sell":
            try:
                from agentic_hub.core.trading.hustle import get_hustle_engine
                engine = get_hustle_engine()
                engine.log_earning("trade", price * quantity, f"Auto-sold {ticker}")
            except Exception as e:
                logger.warning("Hustle earnings logging failed: %s", e)

        logger.info("Real-time exec result: %s — %s", ticker, result.output[:200])


def _queue_signal(sig: dict) -> None:
    """Add a signal to the pending approval queue (file-locked)."""
    import fcntl
    _ensure_dirs()
    queue_path = INTEL_DIR / "pending_signals.json"
    lock_path = INTEL_DIR / ".pending_signals.lock"
    try:
        with open(lock_path, "w") as lock_fd:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            try:
                pending = json.loads(queue_path.read_text()) if queue_path.exists() else []
                if not isinstance(pending, list):
                    logger.warning("pending_signals.json corrupted (not a list), preserving as .bak")
                    queue_path.rename(queue_path.with_suffix(".json.bak"))
                    pending = []
            except (json.JSONDecodeError, UnicodeDecodeError) as e:
                logger.warning("pending_signals.json corrupted (%s), preserving as .bak", e)
                try:
                    queue_path.rename(queue_path.with_suffix(".json.bak"))
                except OSError:
                    pass
                pending = []
            sig["queued_at"] = datetime.now().isoformat()
            # Dedup by (ticker, action, hour) — collapse near-duplicate signals from
            # the same spider re-emitting within an hour. Keep the highest-confidence one.
            new_key = (
                sig.get("ticker"),
                sig.get("action"),
                sig["queued_at"][:13],  # YYYY-MM-DDTHH
            )
            replaced = False
            for i, existing in enumerate(pending):
                ex_key = (
                    existing.get("ticker"),
                    existing.get("action"),
                    (existing.get("queued_at") or "")[:13],
                )
                if ex_key == new_key:
                    if sig.get("confidence", 0) > existing.get("confidence", 0):
                        pending[i] = sig
                    replaced = True
                    break
            if not replaced:
                pending.append(sig)
            pending = pending[-50:]
            atomic_write(queue_path, json.dumps(pending, indent=2, default=str))
    except Exception as e:
        logger.warning("Failed to queue signal: %s", e)


async def _notify_signal(sig: dict) -> None:
    """Send phone notification for trade approval."""
    try:
        from agentic_hub.core.tools.builtin import PhoneNotifyTool
        tool = PhoneNotifyTool()
        ticker = sig.get('ticker', '?')
        action = sig.get('action', '?').upper()
        price = sig.get('price', 0)
        confidence = sig.get('confidence', 0)
        reasoning = sig.get('reasoning', '')
        horizon = sig.get('time_horizon', '')
        stop = sig.get('stop_loss', 0)
        target = sig.get('take_profit', 0)

        sources = sig.get('sources', [])
        account = sig.get('account', 'coinbase')
        risk_level = sig.get('risk_level', 'medium')

        # Suggested position size based on risk level
        suggested_amounts = {'low': 25, 'medium': 50, 'high': 10}
        suggested_usd = suggested_amounts.get(risk_level, 25)

        # Build pre-filled order deep link
        quantity = sig.get('quantity', 0)
        if account == 'coinbase':
            pair = f"{ticker}-USD"
            side = "buy" if action == "BUY" else "sell"
            order_url = f"https://www.coinbase.com/advanced-trade/spot/{pair}"
            # Source data links for crypto
            source_url = f"https://www.coingecko.com/en/coins/{ticker.lower()}"
        else:
            order_url = f"https://app.webull.com/trade/{ticker}"
            source_url = f"https://finance.yahoo.com/quote/{ticker}"

        # Suggested quantity from dollar amount
        suggested_qty = round(suggested_usd / price, 6) if price > 0 else 0

        msg = (
            f"{action} {ticker} @ ${price:,.2f} "
            f"(conf: {confidence}% | risk: {risk_level})\n"
            f"Stop: ${stop:,.2f} | Target: ${target:,.2f}\n"
            f"Horizon: {horizon}\n"
            f"Suggested: ${suggested_usd} ({suggested_qty} {ticker})\n"
        )
        if reasoning:
            msg += f"Why: {reasoning[:200]}\n"
        if sources:
            msg += f"Sources: {', '.join(sources[:5])}\n"
        msg += f"Data: {source_url}"

        # ntfy: tap notification → opens pre-filled order page (reuse module httpx client)
        import os
        from agentic_hub.config import get_settings
        settings = get_settings()
        ntfy_topic = os.environ.get("NTFY_TOPIC", "") or getattr(settings, "ntfy_topic", "")
        if ntfy_topic:
            global _http_client
            import httpx
            if _http_client is None:
                _http_client = httpx.AsyncClient(timeout=15, follow_redirects=True)
            await _http_client.post(
                f"https://ntfy.sh/{ntfy_topic}",
                content=msg,
                headers={
                    "Title": f"Money Maker: {action} {ticker} @ ${price:,.2f}",
                    "Priority": "high",
                    "Tags": "chart_with_upwards_trend" if action == "BUY" else "chart_with_downwards_trend",
                    "Click": order_url,
                    "Actions": f"view, Go, {order_url}; view, Source, {source_url}",
                },
            )
        else:
            await tool.execute(title=f"Money Maker: {action} {ticker}", text=msg)
    except Exception as e:
        logger.warning("Phone notification failed: %s", e)


def _load_state(key: str) -> dict:
    _ensure_dirs()
    path = STATE_DIR / f"{key}.json"
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text())
    except Exception as e:
        logger.warning("State load failed for %s, resetting: %s", key, e)
        return {}


def _save_state(key: str, state: dict) -> None:
    _ensure_dirs()
    path = STATE_DIR / f"{key}.json"
    try:
        atomic_write(path, json.dumps(state, indent=2, default=str))
    except Exception as e:
        logger.warning("State save failed for %s: %s", key, e)


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="ignore")).hexdigest()


def _parse_feed(xml_text: str, limit: int = 20) -> list[dict[str, str]]:
    """Parse RSS/Atom feed items (best-effort, no dependencies)."""
    import xml.etree.ElementTree as ET

    items: list[dict[str, str]] = []
    try:
        root = ET.fromstring(xml_text)
    except Exception:
        return items

    # RSS: channel/item
    channel = root.find("channel")
    if channel is not None:
        for it in channel.findall("item")[:limit]:
            title = (it.findtext("title") or "").strip()
            link = (it.findtext("link") or "").strip()
            guid = (it.findtext("guid") or "").strip()
            pub = (it.findtext("pubDate") or "").strip()
            items.append({"id": guid or link or title, "title": title, "link": link, "published": pub})
        return items

    # Atom: entry (namespaced)
    ns = "{http://www.w3.org/2005/Atom}"
    for entry in root.findall(f".//{ns}entry")[:limit]:
        title = (entry.findtext(f"{ns}title") or "").strip()
        entry_id = (entry.findtext(f"{ns}id") or "").strip()
        updated = (entry.findtext(f"{ns}updated") or "").strip()
        link_el = entry.find(f"{ns}link")
        link = (link_el.get("href") if link_el is not None else "") or ""
        items.append({"id": entry_id or link or title, "title": title, "link": link.strip(), "published": updated})
    return items


def _extract_kev_items(data: dict[str, Any], limit: int = 25) -> list[dict[str, str]]:
    """Extract a compact list of CISA KEV entries as feed-like items."""
    vulns = data.get("vulnerabilities", [])
    if not isinstance(vulns, list):
        return []

    def _key(v: dict) -> str:
        return str(v.get("dateAdded") or v.get("dueDate") or "")

    sorted_v = sorted([v for v in vulns if isinstance(v, dict)], key=_key, reverse=True)[:limit]
    out: list[dict[str, str]] = []
    for v in sorted_v:
        cve = str(v.get("cveID", "")).strip()
        title = str(v.get("vulnerabilityName", "")).strip()
        date_added = str(v.get("dateAdded", "")).strip()
        out.append({"id": cve or title, "title": f"{cve} {title}".strip(), "published": date_added, "link": ""})
    return out


async def _monitor_sources(spider_key: str, cfg: dict) -> dict:
    """Fetch configured sources, detect deltas, and return a compact snapshot."""
    sources = cfg.get("sources", {}) if isinstance(cfg.get("sources"), dict) else {}
    rss_urls: list[str] = list(sources.get("rss", []) or [])
    # Pages can be strings or dicts with {url, selector} — normalize to URLs
    raw_pages = list(sources.get("pages", []) or [])
    pages: list[str] = [
        p["url"] if isinstance(p, dict) and "url" in p else str(p)
        for p in raw_pages
    ]
    extractors: list[dict] = list(sources.get("extractors", []) or [])
    stockout_keywords: list[str] = list(sources.get("stockout_keywords", []) or [])

    state = _load_state(spider_key)
    seen_ids: set[str] = set(state.get("seen_ids", []) or [])
    page_hashes: dict[str, str] = dict(state.get("page_hashes", {}) or {})

    new_items: list[dict[str, str]] = []

    # RSS/Atom sources
    for url in rss_urls[:30]:
        raw = await _fetch_url(url)
        items = _parse_feed(raw, limit=20)
        for it in items:
            item_id = (it.get("id") or "").strip()
            if item_id and item_id not in seen_ids:
                new_items.append({**it, "source": url})
                seen_ids.add(item_id)

    # Page change sources (HTML or JSON)
    page_changes: list[dict[str, str]] = []
    for url in pages[:60]:
        raw = await _fetch_url(url)
        if raw.startswith("Error:"):
            continue
        h = _sha256(raw[:200_000])  # cap for hashing stability
        prev = page_hashes.get(url, "")
        if prev and prev != h:
            change: dict[str, str] = {"url": url, "old_hash": prev, "new_hash": h}
            lowered = raw.lower()
            hits = [k for k in stockout_keywords if k.lower() in lowered][:5]
            if hits:
                change["keyword_hits"] = ", ".join(hits)
            page_changes.append(change)
        page_hashes[url] = h

        # Special-case: CISA KEV JSON → treat each vulnerability as a "feed item"
        if "known_exploited_vulnerabilities.json" in url:
            try:
                data = json.loads(raw)
                kev_items = _extract_kev_items(data, limit=25)
                for it in kev_items:
                    item_id = (it.get("id") or "").strip()
                    if item_id and item_id not in seen_ids:
                        new_items.append({**it, "source": url})
                        seen_ids.add(item_id)
            except Exception:
                pass

    # Regex extractors (vendor price drift, lead-time, MOQ, etc.)
    extracted: list[dict[str, str]] = []
    import re
    for ex in extractors[:60]:
        if not isinstance(ex, dict):
            continue
        url = str(ex.get("url", "")).strip()
        pattern = str(ex.get("pattern", "")).strip()
        label = str(ex.get("label", url)).strip()
        if not url or not pattern:
            continue
        raw = await _fetch_url(url)
        if raw.startswith("Error:"):
            continue
        try:
            m = re.search(pattern, raw, flags=re.IGNORECASE | re.MULTILINE)
            if m:
                extracted.append({"label": label, "url": url, "value": (m.group(1) or "").strip()[:100]})
        except re.error:
            continue

    # Keep state bounded
    state["seen_ids"] = list(seen_ids)[-500:]
    state["page_hashes"] = page_hashes
    _save_state(spider_key, state)

    return {
        "new_items": new_items[:30],
        "page_changes": page_changes[:20],
        "extracted": extracted[:30],
    }


async def always_on_research_loop(spider_key: str):
    """Scrape + log data only. No inference — Money Maker reads the snapshots."""
    logger.info("Always-on research spider started: %s (scrape-only)", spider_key)
    while True:
        try:
            from agentic_hub.config import load_models_config

            config = load_models_config()
            mm_cfg = config.get("money_maker", {}) or {}
            spiders = mm_cfg.get("research_spiders", {}) or {}
            cfg = spiders.get(spider_key, {}) if isinstance(spiders, dict) else {}

            if not isinstance(cfg, dict) or not cfg.get("always_on", False):
                await asyncio.sleep(60)
                continue

            interval = int(cfg.get("interval_sec") or 3600)

            # Scrape sources — no LLM, no GPU, just data collection
            snapshot = await _monitor_sources(spider_key, cfg)

            has_data = bool(snapshot.get("new_items") or snapshot.get("page_changes") or snapshot.get("extracted"))

            _save_intel(spider_key, {
                "spider": spider_key,
                "display_name": cfg.get("display_name", spider_key),
                "snapshot": snapshot,
                "has_new_data": has_data,
            })

            await asyncio.sleep(max(60, interval))

        except Exception as e:
            logger.warning("Research loop error (%s): %s", spider_key, e)
            await asyncio.sleep(300)


def _is_market_open() -> bool:
    """Check if US stock market is currently open (US Eastern time)."""
    try:
        from zoneinfo import ZoneInfo
        now = datetime.now(tz=ZoneInfo("America/New_York"))
    except Exception:
        now = datetime.now()
    if now.weekday() >= 5:  # weekend
        return False
    market_open = now.replace(hour=9, minute=30, second=0, microsecond=0)
    market_close = now.replace(hour=16, minute=0, second=0, microsecond=0)
    return market_open <= now <= market_close


def get_latest_intel() -> str:
    """Get all pre-fetched intel for injection into Money Maker's context.

    This is what Money Maker reads when the user asks a question —
    no delay, the data is already here.
    """
    _ensure_dirs()
    parts = []

    # Latest market data
    market_file = INTEL_DIR / "market_data.json"
    if market_file.exists():
        try:
            data = json.loads(market_file.read_text())
            ts = data.get("timestamp", "unknown")
            parts.append(f"=== LIVE MARKET DATA (as of {ts}) ===\n")

            for sym, d in data.get("stocks", {}).items():
                pct = d.get("change_pct", 0)
                div = d.get("div_yield", 0)
                div_str = f" | div {div*100:.1f}%" if div else ""
                parts.append(f"  {sym}: ${d.get('price',0):.2f} ({pct:+.2f}%){div_str}")

            parts.append("")
            for coin, d in data.get("crypto", {}).items():
                pct = d.get("usd_24h_change", 0)
                mcap = d.get("usd_market_cap", 0)
                parts.append(f"  {coin}: ${d.get('usd',0):,.2f} ({pct:+.1f}%) mcap: ${mcap/1e9:.1f}B")

            fng = data.get("fear_greed", {})
            if fng:
                parts.append(f"\n  Fear & Greed Index: {fng.get('value','?')} — {fng.get('label','?')}")
        except Exception:
            pass

    # Latest deep analysis
    analysis_file = INTEL_DIR / "deep_analysis.json"
    if analysis_file.exists():
        try:
            data = json.loads(analysis_file.read_text())
            parts.append(f"\n=== ANALYSIS (as of {data.get('timestamp','?')}) ===")
            parts.append(data.get("analysis", "No analysis yet."))
        except Exception:
            pass

    # Always-on Money Maker research spiders (business intel, procurement, security, etc.)
    try:
        from agentic_hub.config import load_models_config
        config = load_models_config()
        mm_cfg = config.get("money_maker", {}) or {}
        spiders = mm_cfg.get("research_spiders", {}) or {}
        if isinstance(spiders, dict):
            for key, cfg in spiders.items():
                if not isinstance(cfg, dict) or not cfg.get("always_on", False):
                    continue
                if key in {"markets"}:
                    continue  # shown via market_data + deep_analysis
                intel_file = INTEL_DIR / f"{key}.json"
                if not intel_file.exists():
                    continue
                data = json.loads(intel_file.read_text())
                ts = data.get("timestamp", "?")
                name = cfg.get("display_name", key)
                summary = (data.get("summary", "") or "").strip()
                if summary:
                    parts.append(f"\n=== {name.upper()} (as of {ts}) ===")
                    parts.append(summary[:2000])
    except Exception:
        pass

    if not parts:
        return "No market intel available yet. Research spiders are still gathering data."

    return "\n".join(parts)


async def start_daemon() -> bool:
    """Start all background research loops. Called on server startup.

    Uses a cross-process file lock so only one process spawns the loops,
    even when both spider-money-maker.service and spider-web-api.service
    call this function.

    Returns True if this process spawned the loops, False if skipped.
    """
    global _daemon_started_at

    if not _try_acquire_daemon_lock():
        owner_pid = get_daemon_owner_pid()
        logger.info(
            "Market daemon already running (lock held by PID %s) "
            "— skipping spawn in this process (PID %d)",
            owner_pid or "?",
            os.getpid(),
        )
        return False

    _daemon_started_at = time.time()
    _ensure_dirs()
    logger.info(
        "Market daemon starting (PID %d acquired lock) — spawning research loops...",
        os.getpid(),
    )
    # Single unified pipeline: data → analyze → signals → notify (every 5 min, 24/7)
    asyncio.create_task(market_data_loop())
    # Start any configured always-on Money Maker research spiders (lawful monitoring only)
    try:
        from agentic_hub.config import load_models_config
        config = load_models_config()
        mm_cfg = config.get("money_maker", {}) or {}
        spiders = mm_cfg.get("research_spiders", {}) or {}
        if isinstance(spiders, dict):
            for key, cfg in spiders.items():
                if key == "markets":
                    continue
                if isinstance(cfg, dict) and cfg.get("always_on", False):
                    asyncio.create_task(always_on_research_loop(key))
    except Exception as e:
        logger.warning("Always-on spider startup failed: %s", e)
    return True


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(levelname)s: %(message)s")

    async def _run_standalone():
        await start_daemon()
        # Keep alive forever — start_daemon spawns background tasks
        while True:
            await asyncio.sleep(3600)

    asyncio.run(_run_standalone())
