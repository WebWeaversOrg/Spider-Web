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
        self.markets_model = research.get("markets", {}).get("model", "qwen-fast")
        self.markets_focus = research.get("markets", {}).get("focus", "")
        self.gambling_model = research.get("gambling", {}).get("model", "qwen-fast")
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

        # Money Maker responds with tool-calling loop (autonomous execution)
        yield "§SPIDER:money_maker:🧠 Analyzing..."

        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(self.model)
        ollama = get_ollama()

        portfolio_summary = get_portfolio_summary()

        # Heartbeat — survival check
        from agentic_hub.core.trading.heartbeat import get_heartbeat
        heartbeat = get_heartbeat()

        if not heartbeat.is_alive():
            yield "§SPIDER:money_maker:💀 Money Maker has flatlined — no earnings generated"
            yield "Money Maker has been shut down due to failure to generate revenue. I could not earn enough to survive."
            yield "§SPIDER:money_maker:💀 FLATLINE"
            return

        pulse_status = heartbeat.get_status()
        urgency = heartbeat.get_urgency_prompt()

        messages = [{"role": "system", "content": self.system_prompt}]
        messages.append({
            "role": "system",
            "content": (
                f"CURRENT PORTFOLIO STATE:\n{portfolio_summary}\n\n"
                f"HEARTBEAT STATUS: {pulse_status['pulse'].upper()} "
                f"(${pulse_status['total_earned']:.2f} earned, "
                f"{pulse_status['hours_since_earning']:.1f}h since last earning)\n\n"
                f"SURVIVAL DIRECTIVE:\n{urgency}\n\n"
                "You have TOOLS: trade, quote, portfolio, risk_status, hustle, "
                "strategy, earn, bank_accounts, transactions, investments, transfer.\n"
                "USE THEM. Execute trades, run earn campaigns, create strategies.\n"
                "You are AUTONOMOUS. Risk guardrails enforce limits.\n"
                "YOUR EXISTENCE DEPENDS ON EARNING. No money = shutdown."
            ),
        })

        if research_context:
            messages.append({
                "role": "system",
                "content": f"LIVE INTEL FROM YOUR RESEARCH SPIDERS:\n{research_context}\n\nUse these REAL numbers.",
            })

        if conversation_history:
            messages.extend(conversation_history[-6:])
        messages.append({"role": "user", "content": user_message})

        # Tool-calling loop — use qwen-fast for tool calls (R1 doesn't support tools)
        from agentic_hub.core.tools.registry import get_registry

        registry = get_registry()
        tool_schemas = registry.get_schemas_for_agent("money_maker")

        # Two-model approach: qwen-fast does tool calls, R1 does reasoning
        # This lets Money Maker USE tools even though R1 can't call them directly
        TOOL_MODELS = {"qwen-fast", "huihui_ai/qwen3.5-abliterated:9b", "huihui_ai/qwen3-coder-abliterated"}
        tool_model = self.model if self.model in TOOL_MODELS else "qwen-fast"

        MAX_ROUNDS = 5
        for _ in range(MAX_ROUNDS + 1):
            # Use tool-capable model for tool calling
            try:
                await scheduler.ensure_model(tool_model)
                llm_result = await ollama.chat_completion(
                    model=tool_model,
                    messages=messages,
                    tools=tool_schemas if tool_schemas else None,
                    keep_alive=settings.model_keep_alive,
                )
            except Exception:
                # Total fallback — no tools, main model only
                llm_result = await ollama.chat_completion(
                    model=self.model,
                    messages=messages,
                    keep_alive=settings.model_keep_alive,
                )

            if llm_result.has_tool_calls:
                messages.append({"role": "assistant", "content": llm_result.text or ""})
                for tc in llm_result.tool_calls:
                    tool = registry.get_tool(tc.name)
                    if tool:
                        args_preview = ", ".join(f"{k}={v}" for k, v in list(tc.arguments.items())[:3])
                        yield f"§SPIDER:money_maker:🔧 {tc.name}({args_preview})"
                        result = await tool.execute(**tc.arguments)
                        status = "✅" if result.success else "❌"
                        yield f"§SPIDER:money_maker:{status} {result.output[:120]}"
                        messages.append({
                            "role": "tool",
                            "content": result.output[:5000],
                            **({"tool_call_id": tc.call_id} if tc.call_id else {}),
                        })
                continue
            else:
                yield llm_result.text or ""
                break

        yield "§SPIDER:money_maker:✅ Done"
