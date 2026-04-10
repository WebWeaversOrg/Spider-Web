"""Opus Orchestrator — the brain of Spider Web.

All user input flows through here. When cloud API keys are configured,
Opus (Claude) classifies tasks and routes them. Without keys, a fast
keyword-based classifier handles routing to local agents.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)

AGENT_MAP = {
    "code": "code_team",
    "research": "scholar",
    "automate": "automator",
    "chat": "oracle",
    "direct": "oracle",  # Cloud only for code — everything else stays local
}

# Keyword patterns for local-only classification fallback
CODE_PATTERNS = re.compile(
    r"\b(code|function|class|def |import |debug|refactor|implement|compile|syntax|"
    r"bug|error|exception|variable|method|api|endpoint|test|unit test|write a?\s*(?:script|program|app))\b",
    re.IGNORECASE,
)
RESEARCH_PATTERNS = re.compile(
    r"\b(research|summarize|explain|what is|how does|compare|analyze|overview|"
    r"tell me about|look up|find out|information|define)\b",
    re.IGNORECASE,
)
AUTOMATE_PATTERNS = re.compile(
    r"\b(git |docker|deploy|build|make|npm |pip |shell|bash|cron|file|directory|"
    r"move|copy|delete|rename|chmod|systemctl|service|install|disk|space|"
    r"run |execute|check |list |show |status|process|port|kill|restart|"
    r"ls |df |du |free |top |ps |uptime|who)\b",
    re.IGNORECASE,
)


def _keyword_classify(text: str) -> dict:
    """Fast keyword-based classification when Opus isn't available."""
    code_score = len(CODE_PATTERNS.findall(text))
    research_score = len(RESEARCH_PATTERNS.findall(text))
    auto_score = len(AUTOMATE_PATTERNS.findall(text))

    if code_score > research_score and code_score > auto_score:
        return {"route": "code", "reason": "keyword match: code", "complexity": "medium"}
    if research_score > auto_score:
        return {"route": "research", "reason": "keyword match: research", "complexity": "low"}
    if auto_score > 0:
        return {"route": "automate", "reason": "keyword match: automation", "complexity": "low"}
    return {"route": "chat", "reason": "default: general conversation", "complexity": "low"}


class Orchestrator:
    """Central brain of Spider Web. Classifies → routes → streams response."""

    def __init__(self):
        self._models_config = load_models_config()
        self._settings = get_settings()
        self._has_anthropic = bool(self._settings.anthropic_api_key)
        self._has_openai = bool(self._settings.openai_api_key)

    def _get_agent_model(self, agent_name: str) -> str:
        """Resolve the local model for an agent, respecting env overrides."""
        override = getattr(self._settings, f"{agent_name}_model", "")
        if override:
            return override
        return self._models_config["agents"][agent_name]["local_model"]

    def _get_agent_system_prompt(self, agent_name: str) -> str:
        return self._models_config["agents"][agent_name].get("system_prompt", "")

    async def _classify(
        self, user_message: str, conversation_history: list[dict] | None
    ) -> dict:
        """Classify using Opus if available, else keyword fallback."""
        if self._has_anthropic:
            try:
                from agentic_hub.core.cloud_client import get_anthropic
                anthropic = get_anthropic()
                return await anthropic.classify(user_message, conversation_history)
            except Exception as e:
                logger.warning(f"Opus classification failed, falling back to keywords: {e}")
        return _keyword_classify(user_message)

    async def process(
        self,
        user_message: str,
        conversation_history: list[dict] | None = None,
    ) -> AsyncIterator[str]:
        """Process user input: classify → route → stream response."""
        # Step 1: Classify
        routing = await self._classify(user_message, conversation_history)
        route = routing.get("route", "chat")
        complexity = routing.get("complexity", "medium")
        agent_name = AGENT_MAP.get(route, "oracle")

        # If cloud not available, downgrade cloud-only routes
        if agent_name == "code_team" and not (self._has_anthropic and self._has_openai):
            # Fall back to local oracle for code tasks when no cloud keys
            agent_name = "oracle"
            logger.info("Code Team unavailable (no API keys), routing to Oracle")
        if agent_name == "opus" and not self._has_anthropic:
            agent_name = "oracle"

        logger.info(f"Route: {route} -> {agent_name} (complexity: {complexity})")

        mode = "cloud" if agent_name in ("code_team", "opus") else "local"
        yield f"*[{agent_name} · {mode}]*\n\n"

        # Step 2: Route
        if agent_name == "code_team":
            from agentic_hub.core.code_team import CodeTeam
            code_team = CodeTeam()
            async for chunk in code_team.solve(user_message, conversation_history):
                yield chunk
            return

        # Local agent (scholar, automator, oracle)
        model_name = self._get_agent_model(agent_name)
        system_prompt = self._get_agent_system_prompt(agent_name)

        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(model_name)

        # RAG context injection for Scholar
        rag_context = ""
        if agent_name == "scholar":
            try:
                from agentic_hub.core.rag import RAGPipeline
                rag = RAGPipeline()
                results = await rag.query(user_message)
                if results:
                    rag_context = rag.build_context(results)
                    logger.info(f"RAG: injected {len(results)} chunks for Scholar")
            except Exception as e:
                logger.warning(f"RAG query failed (non-fatal): {e}")

        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        if rag_context:
            messages.append({"role": "system", "content": rag_context})
        if conversation_history:
            messages.extend(conversation_history[-6:])
        messages.append({"role": "user", "content": user_message})

        ollama = get_ollama()
        # For Automator: collect full response, then extract and run commands
        if agent_name == "automator":
            full_response = await ollama.chat(
                model=model_name,
                messages=messages,
                stream=False,
                keep_alive=self._settings.model_keep_alive,
            )
            yield full_response

            # Extract and execute FIRST shell command from code blocks
            import re
            code_blocks = re.findall(r"```(?:bash|sh|shell)?\n(.*?)```", full_response, re.DOTALL)
            if code_blocks:
                from agentic_hub.core.sandbox import execute, is_blocked, is_safe
                # Only run the first code block to avoid spam
                cmd_block = code_blocks[0]
                executed = False
                for line in cmd_block.strip().split("\n"):
                    cmd = line.strip()
                    if not cmd or cmd.startswith("#"):
                        continue
                    if executed:
                        break  # One command per request
                    block = is_blocked(cmd)
                    if block:
                        yield f"\n\n> ⛔ `{cmd}` — {block}\n"
                        continue
                    safe = is_safe(cmd)
                    yield f"\n\n> 🔧 Running: `{cmd}`{' ✓' if safe else ''}\n"
                    result = await execute(cmd)
                    if result.stdout:
                        yield f"```\n{result.stdout}\n```\n"
                    if result.stderr and result.returncode != 0:
                        yield f"⚠️ `{result.stderr[:200]}`\n"
                    if result.timed_out:
                        yield "⏱️ Timed out.\n"
                    executed = True
            # Invisible review chain for automator
            from agentic_hub.core.chains import should_chain, refine_with_review
            if should_chain(agent_name, full_response):
                refined = await refine_with_review(agent_name, full_response, user_message)
                if refined:
                    yield f"\n\n{refined}"
        else:
            # Scholar, Oracle — get full response, then optionally refine
            full_response = await ollama.chat(
                model=model_name,
                messages=messages,
                stream=False,
                keep_alive=self._settings.model_keep_alive,
            )

            # Invisible review chain — debate happens behind the scenes
            from agentic_hub.core.chains import should_chain, refine_with_review
            if should_chain(agent_name, full_response):
                refined = await refine_with_review(agent_name, full_response, user_message)
                if refined:
                    yield refined  # Show ONLY the refined version
                else:
                    yield full_response  # Reviewer found no issues
            else:
                yield full_response

    def _build_messages(
        self, user_message: str, conversation_history: list[dict] | None
    ) -> list[dict]:
        messages = []
        if conversation_history:
            messages.extend(conversation_history[-6:])
        messages.append({"role": "user", "content": user_message})
        return messages

    async def get_routing_info(self, user_message: str) -> dict:
        """Preview how a message would be routed."""
        return await self._classify(user_message, None)
