"""Code Team — Codex (or local fallback) writes, Opus validates.

Architecture:
- Codex available: Codex writes code → Opus validates (2 API calls)
- Codex unavailable: best local coding model writes → Opus validates (1 API call)
- Opus is always the lead. The coder is the worker.
"""
from __future__ import annotations

import logging
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)

CODER_SYSTEM = """You are an expert software engineer. Write complete, production-quality code.
No TODOs, no placeholders, no shortcuts. Explain your approach in 2-3 sentences,
then provide the full working code."""

OPUS_VALIDATE = """You are the technical lead validating code from your team.
Review for: correctness, edge cases, security, performance, and code quality.

If the code is GOOD: say "APPROVED" then present the solution cleanly to the user.
Include the code. Add any minor improvements inline.

If the code has REAL problems: fix them yourself and present the corrected solution.
Do NOT mention the review process — just give the user the best answer directly."""

# Local coding models ranked by preference
LOCAL_CODERS = [
    "qwen2.5-coder-7b:latest",
    "qwen2.5-coder:7b",
    "qwen2.5:7b",
    "llama3.1:8b",
]


class CodeTeam:
    """Codex writes, Opus validates. Local fallback when Codex unavailable."""

    def __init__(self):
        config = load_models_config()
        ct_config = config.get("code_team", {})
        self.opus_model = ct_config.get("opus_model", "claude-opus-4-20250514")
        self.codex_model = ct_config.get("codex_model", "gpt-4.1")

    async def _find_local_coder(self) -> str:
        """Find the best available local coding model."""
        ollama = get_ollama()
        available = await ollama.list_models()
        available_names = {m.get("name", "") for m in available}

        for model in LOCAL_CODERS:
            if model in available_names:
                return model

        # Fallback to anything available
        if available:
            return available[0].get("name", "llama3.1:8b")
        return "llama3.1:8b"

    async def solve(
        self,
        user_message: str,
        conversation_history: list[dict] | None = None,
    ) -> AsyncIterator[str]:
        """Coder writes, Opus validates."""
        settings = get_settings()

        # === STEP 1: Coder writes the solution ===
        code_solution = None
        coder_name = "codex"

        # Try Codex first
        if settings.openai_api_key:
            try:
                yield "**[Code Team]** 💻 Codex writing solution...\n\n"
                from agentic_hub.core.cloud_client import get_openai
                openai_client = get_openai()
                code_solution = await openai_client.chat(
                    messages=[{"role": "user", "content": user_message}],
                    model=self.codex_model,
                    max_tokens=4096,
                    temperature=0.4,
                )
            except Exception as e:
                logger.warning(f"Codex unavailable: {e}")
                code_solution = None

        # Fallback to local coder
        if code_solution is None:
            local_model = await self._find_local_coder()
            coder_name = local_model.split(":")[0]
            yield f"**[Code Team]** 🕷️ {coder_name} writing solution...\n\n"

            scheduler = get_gpu_scheduler()
            await scheduler.ensure_model(local_model)

            ollama = get_ollama()
            code_solution = await ollama.chat(
                model=local_model,
                messages=[
                    {"role": "system", "content": CODER_SYSTEM},
                    {"role": "user", "content": user_message},
                ],
                stream=False,
                keep_alive=settings.model_keep_alive,
            )

        # === STEP 2: Opus validates ===
        if settings.anthropic_api_key:
            yield "**[Code Team]** 🧠 Opus validating...\n\n"

            try:
                from agentic_hub.core.cloud_client import get_anthropic
                anthropic = get_anthropic()

                validation = await anthropic.chat(
                    messages=[{
                        "role": "user",
                        "content": (
                            f"## User's request\n{user_message}\n\n"
                            f"## {coder_name}'s solution\n{code_solution}"
                        ),
                    }],
                    model=self.opus_model,
                    system=OPUS_VALIDATE,
                    max_tokens=4096,
                    temperature=0.2,
                )

                # Opus returns the final answer directly
                yield validation
            except Exception as e:
                logger.warning(f"Opus validation failed: {e}")
                yield code_solution
                yield "\n\n*⚠️ Opus validation unavailable*"
        else:
            # No Opus — just return the coder's solution
            yield code_solution
