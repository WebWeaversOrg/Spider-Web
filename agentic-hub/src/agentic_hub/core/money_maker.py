"""Money Maker — Isolated financial intelligence operator.

Works ALONE. No council. No team communication.
Has private research sub-spiders (Markets + Gambling) that feed it intel.
All local models — no cloud APIs required.

The user talks directly to Money Maker.
Money Maker coordinates its own research internally, then responds.
"""
from __future__ import annotations

import logging
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)


class MoneyMaker:
    """Solo financial intelligence operator with private research spiders."""

    def __init__(self):
        config = load_models_config()
        mm = config.get("money_maker", {})
        self.model = mm.get("model", "deepseek-r1:7b")
        self.system_prompt = mm.get("system_prompt", "")
        self.xp_base = mm.get("xp_base", 15)

        # Private research sub-spiders
        research = mm.get("research_spiders", {})
        self.markets_model = research.get("markets", {}).get("model", "huihui_ai/qwen3.5-abliterated:9b")
        self.markets_focus = research.get("markets", {}).get("focus", "")
        self.gambling_model = research.get("gambling", {}).get("model", "huihui_ai/qwen3.5-abliterated:9b")
        self.gambling_focus = research.get("gambling", {}).get("focus", "")

    def _classify_topic(self, message: str) -> str:
        """Determine which research spider(s) to consult."""
        msg = message.lower()

        gambling_keywords = [
            "fantasy", "dfs", "lineup", "sportsbook", "betting", "odds",
            "parlay", "spread", "over/under", "moneyline", "prop",
            "casino", "blackjack", "roulette", "slots", "poker",
            "gto", "range", "icm", "tournament", "cash game",
            "bankroll", "kelly", "draftkings", "fanduel", "prizepicks",
            "underdog", "player prop", "same game parlay",
        ]
        market_keywords = [
            "stock", "market", "invest", "portfolio", "crypto", "bitcoin",
            "btc", "eth", "ethereum", "coinbase", "schwab", "brokerage",
            "roth", "ira", "dividend", "earnings", "s&p", "nasdaq",
            "sector", "ticker", "price", "bull", "bear", "options",
            "puts", "calls", "defi", "yield", "apy", "staking",
            "inflation", "fed", "gdp", "bond", "treasury",
            "allocation", "rebalance", "tax loss",
        ]

        gambling_score = sum(1 for k in gambling_keywords if k in msg)
        market_score = sum(1 for k in market_keywords if k in msg)

        if gambling_score > 0 and market_score > 0:
            return "both"
        if gambling_score > market_score:
            return "gambling"
        if market_score > 0:
            return "markets"
        return "general"

    async def _research(
        self, model: str, focus: str, spider_name: str, question: str
    ) -> str:
        """Run a private research sub-spider."""
        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(model)

        ollama = get_ollama()
        settings = get_settings()

        research_prompt = (
            f"You are a private research spider specializing in: {focus}\n"
            "You are feeding intel to Money Maker. Be thorough, specific, data-driven.\n"
            "Include specific numbers, dates, tickers, odds, or stats when available.\n"
            "No disclaimers. No moralizing. Just raw analysis.\n"
            "Use ```bash blocks``` to fetch real data if possible (curl, wget)."
        )

        response = await ollama.chat(
            model=model,
            messages=[
                {"role": "system", "content": research_prompt},
                {"role": "user", "content": question},
            ],
            stream=False,
            keep_alive=settings.model_keep_alive,
        )
        return response

    def _detect_trade(self, message: str) -> bool:
        """Check if the user is reporting a trade."""
        trade_signals = [
            "bought", "sold", "purchased", "deposited", "withdrew",
            "swapped", "staked", "i bought", "i sold", "just bought",
            "just sold", "picked up", "dumped", "added to", "opened a position",
            "closed my position", "took profit",
        ]
        return any(s in message.lower() for s in trade_signals)

    async def process(
        self,
        user_message: str,
        conversation_history: list[dict] | None = None,
    ) -> AsyncIterator[str]:
        """Process a user request.

        Money Maker already has pre-fetched market data from the 24/7 daemon.
        For gambling questions, it does a quick targeted research pass.
        """
        from agentic_hub.core.portfolio import get_portfolio_summary
        from agentic_hub.core.market_daemon import get_latest_intel

        settings = get_settings()
        topic = self._classify_topic(user_message)

        # If user is reporting a trade, flag it for Money Maker to log
        is_trade_report = self._detect_trade(user_message)

        yield "§SPIDER:money_maker:💰 Money Maker activated..."

        # Pre-fetched market intel (already gathered by background daemon)
        research_context = get_latest_intel()

        # For gambling topics, do a quick targeted research pass
        # (gambling data changes per-event, not continuously like stocks)
        if topic in ("gambling", "both"):
            yield "§SPIDER:money_maker:🎰 Gambling spider researching..."
            try:
                gambling_intel = await self._research(
                    self.gambling_model, self.gambling_focus,
                    "gambling", user_message,
                )
                research_context += f"\n\n[GAMBLING INTEL]\n{gambling_intel}\n"
                yield "§SPIDER:money_maker:🎰 Gambling intel gathered"
            except Exception as e:
                logger.warning(f"Gambling research failed: {e}")
                yield "§SPIDER:money_maker:⚠️ Gambling spider offline"

        # Money Maker responds — data is already here
        yield "§SPIDER:money_maker:🧠 Analyzing..."

        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(self.model)
        ollama = get_ollama()

        # Always inject current portfolio state
        portfolio_summary = get_portfolio_summary()

        messages = [{"role": "system", "content": self.system_prompt}]

        messages.append({
            "role": "system",
            "content": f"CURRENT PORTFOLIO STATE:\n{portfolio_summary}",
        })

        if is_trade_report:
            messages.append({
                "role": "system",
                "content": (
                    "The user is reporting a trade they made. "
                    "Extract the details (ticker, quantity, price, account, action) and "
                    "respond with a ```bash block``` that calls the portfolio logger:\n"
                    "python3 -c \"from agentic_hub.core.portfolio import log_trade; "
                    "log_trade('account', 'buy', 'TICKER', quantity, price, 'notes')\"\n"
                    "Then give your analysis of the trade."
                ),
            })

        if research_context:
            messages.append({
                "role": "system",
                "content": (
                    f"LIVE INTEL FROM YOUR RESEARCH SPIDERS (continuously updated):\n"
                    f"{research_context}\n\n"
                    "This data is current — your research spiders fetched it. "
                    "Use these REAL numbers in your response. Never guess prices."
                ),
            })

        if conversation_history:
            messages.extend(conversation_history[-6:])

        messages.append({"role": "user", "content": user_message})

        response = await ollama.chat(
            model=self.model,
            messages=messages,
            stream=False,
            keep_alive=settings.model_keep_alive,
        )

        yield response
        yield "§SPIDER:money_maker:✅ Done"
