#!/usr/bin/env python3
"""Spider.Web Trading MCP Server.

Exposes spider.Web's trading tools as MCP tools for Claude Code.
Money Maker can call these to execute trades, check portfolio,
run strategies, and earn free crypto — all autonomously.

Usage (Claude Code .claude.json):
    "spider-trading": {
        "command": "/path/to/spider.Web/.venv/bin/python",
        "args": ["/path/to/spider.Web/trading_mcp_server.py"],
        "type": "stdio"
    }
"""
import asyncio
import json
import os
import sys

# Add spider.Web to path so we can import the trading modules
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "src"))

from mcp.server.fastmcp import FastMCP

mcp = FastMCP(
    "spider-trading",
    instructions=(
        "Spider.Web trading tools. Execute trades, manage portfolio, "
        "run autonomous strategies, and earn free crypto. "
        "All trades go through risk guardrails before execution."
    ),
)


def _run_async(coro):
    """Run an async coroutine from sync MCP tool context."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop and loop.is_running():
        # Submit to the existing loop instead of creating a new one (avoids uvloop deadlock)
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        return future.result(timeout=60)
    return asyncio.run(coro)


# ── Quote Tools ──────────────────────────────────────────────

@mcp.tool()
def trading_quote(ticker: str) -> str:
    """Get real-time price quote for a stock or crypto ticker."""
    from agentic_hub.core.trading.tools import QuoteTool
    tool = QuoteTool()
    result = _run_async(tool.execute(ticker=ticker))
    if result.success:
        return result.output
    return json.dumps({"error": result.error})


# ── Portfolio Tools ──────────────────────────────────────────

@mcp.tool()
def trading_portfolio(account: str = "all") -> str:
    """View current portfolio balances, positions, and P&L across all accounts.
    Accounts: all, coinbase, webull_brokerage, roth_ira"""
    from agentic_hub.core.trading.tools import PortfolioTool
    tool = PortfolioTool()
    result = _run_async(tool.execute(account=account))
    return result.output if result.success else json.dumps({"error": result.error})


@mcp.tool()
def trading_risk_status() -> str:
    """Check current risk guardrail status: trade count, P&L, limits."""
    from agentic_hub.core.trading.tools import RiskStatusTool
    tool = RiskStatusTool()
    result = _run_async(tool.execute())
    return result.output if result.success else json.dumps({"error": result.error})


# ── Trade Execution ──────────────────────────────────────────

@mcp.tool()
def trading_execute(
    account: str,
    action: str,
    ticker: str,
    quantity: float,
    price: float,
    strategy: str,
    reason: str,
    order_type: str = "market",
    stop_loss: float = 0.0,
) -> str:
    """Execute a buy or sell order. Goes through risk guardrails first.
    account: coinbase, webull_brokerage, roth_ira
    action: buy, sell"""
    import math
    errors = []
    if action not in ("buy", "sell"):
        errors.append(f"action must be 'buy' or 'sell', got '{action}'")
    if not ticker or not ticker.strip():
        errors.append("ticker is required")
    if math.isnan(quantity) or math.isinf(quantity) or quantity <= 0:
        errors.append(f"quantity must be positive, got {quantity}")
    if math.isnan(price) or math.isinf(price) or price <= 0:
        errors.append(f"price must be positive, got {price}")
    if math.isnan(stop_loss) or math.isinf(stop_loss) or stop_loss < 0:
        errors.append(f"stop_loss must be non-negative, got {stop_loss}")
    if account not in ("coinbase", "webull_brokerage", "roth_ira"):
        errors.append(f"invalid account: {account}")
    if errors:
        return json.dumps({"error": "; ".join(errors)})
    from agentic_hub.core.trading.tools import TradeTool
    tool = TradeTool()
    result = _run_async(tool.execute(
        account=account, action=action, ticker=ticker,
        quantity=quantity, price=price, strategy=strategy,
        reason=reason, order_type=order_type, stop_loss=stop_loss,
    ))
    return result.output if result.success else json.dumps({"error": result.error, "output": result.output})


# ── Strategy Tools ───────────────────────────────────────────

@mcp.tool()
def trading_strategy(
    action: str,
    name: str = "",
    ticker: str = "",
    amount: float = 0.0,
    frequency: str = "daily",
    buy_below: float = 0.0,
    sell_above: float = 0.0,
    account: str = "coinbase",
) -> str:
    """Manage autonomous trading strategies (DCA, threshold).
    action: list, create_dca, create_threshold, enable, disable, remove"""
    from agentic_hub.core.trading.tools import StrategyTool
    tool = StrategyTool()
    result = _run_async(tool.execute(
        action=action, name=name, ticker=ticker, amount=amount,
        frequency=frequency, buy_below=buy_below, sell_above=sell_above,
        account=account,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


# ── Earn Tools ───────────────────────────────────────────────

@mcp.tool()
def trading_earn(action: str = "check") -> str:
    """Coinbase Earn automation — watch videos, answer quizzes, claim free crypto.
    action: check (count available) or run (do all campaigns)"""
    from agentic_hub.core.trading.tools import EarnTool
    tool = EarnTool()
    result = _run_async(tool.execute(action=action))
    return result.output if result.success else json.dumps({"error": result.error})


# ── Hustle / Bootstrap Tracker ───────────────────────────────

@mcp.tool()
def trading_hustle(
    action: str = "progress",
    source: str = "",
    amount: float = 0.0,
    description: str = "",
) -> str:
    """Track zero-capital earnings toward the self-funding goal.
    action: progress, log_earning, opportunities, seed
    source: airdrop, dfs, sportsbook, referral, credit_card"""
    from agentic_hub.core.trading.tools import HustleTool
    tool = HustleTool()
    result = _run_async(tool.execute(
        action=action, source=source, amount=amount, description=description,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


# ── Research Tools (FinceptTerminal-powered) ─────────────────

@mcp.tool()
def trading_macro(indicator: str, series_id: str = "", country: str = "US") -> str:
    """Macro data: yield_curve, mortgage_rates, financial_stress,
    treasury_rates, exchange_rates, fred_series, world_bank, imf"""
    from agentic_hub.core.trading.tools import MacroTool
    tool = MacroTool()
    result = _run_async(tool.execute(
        indicator=indicator, series_id=series_id, country=country,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


@mcp.tool()
def trading_edgar(action: str, ticker: str, sections: str = "business,risk_factors", statement: str = "income") -> str:
    """SEC EDGAR: 10k_sections, financials, insider_trades, 13f_holdings"""
    from agentic_hub.core.trading.tools import EDGARTool
    tool = EDGARTool()
    result = _run_async(tool.execute(
        action=action, ticker=ticker, sections=sections, statement=statement,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


@mcp.tool()
def trading_technicals(ticker: str, indicators: str = "rsi,macd,sma_20,bollinger") -> str:
    """Technical indicators: rsi, macd, sma_20, sma_50, sma_200, bollinger, atr, etc."""
    from agentic_hub.core.trading.tools import TechnicalAnalysisTool
    tool = TechnicalAnalysisTool()
    result = _run_async(tool.execute(ticker=ticker, indicators=indicators))
    return result.output if result.success else json.dumps({"error": result.error})


@mcp.tool()
def trading_real_estate(action: str, region: str, region_type: str = "metro") -> str:
    """Real estate: home_values, rental, hud_rent"""
    from agentic_hub.core.trading.tools import RealEstateTool
    tool = RealEstateTool()
    result = _run_async(tool.execute(
        action=action, region=region, region_type=region_type,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


# ── Prediction Markets ───────────────────────────────────────

@mcp.tool()
def trading_polymarket(
    action: str,
    query: str = "",
    token_id: str = "",
    side: str = "BUY",
    size: float = 0.0,
    price: float = 0.0,
) -> str:
    """Polymarket prediction markets.
    action: top_markets, search, get_prices, place_order"""
    from agentic_hub.core.trading.tools import PolymarketTool
    tool = PolymarketTool()
    result = _run_async(tool.execute(
        action=action, query=query, token_id=token_id,
        side=side, size=size, price=price,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


# ── DeFi / Jupiter ──────────────────────────────────────────

@mcp.tool()
def trading_defi(
    action: str,
    chain: str = "",
    stablecoin: str = "false",
    input_token: str = "SOL",
    output_token: str = "USDC",
    amount: float = 0.0,
    protocol: str = "",
) -> str:
    """DeFi operations: top_yields, swap_quote, protocol_tvl"""
    from agentic_hub.core.trading.tools import DeFiYieldTool
    tool = DeFiYieldTool()
    result = _run_async(tool.execute(
        action=action, chain=chain, stablecoin=stablecoin,
        input_token=input_token, output_token=output_token,
        amount=amount, protocol=protocol,
    ))
    return result.output if result.success else json.dumps({"error": result.error})


if __name__ == "__main__":
    mcp.run()
