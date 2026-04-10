"""Code Team — Opus and Coder have a real conversation.

This is NOT a validation stamp. Opus and the Coder actually talk to each other:

1. Coder writes initial solution
2. Opus reviews — gives real critique, asks questions, suggests changes
3. Coder revises based on Opus's feedback
4. Opus either approves or pushes back again
5. User sees the final result + the conversation that produced it

The spider bubbles on the ship show this dialogue in real-time.
"""
from __future__ import annotations

import logging
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)

CODER_SYSTEM = """You are an expert software engineer. Write complete, production-quality code.
No TODOs, no placeholders. When you receive review feedback, address EVERY point —
don't ignore criticism. If you disagree with feedback, explain why."""

OPUS_REVIEW_SYSTEM = """You are the technical lead on this code team. Review the code like you're
responsible for shipping it to production.

DO NOT just say "APPROVED" unless the code is genuinely excellent.
Give specific, actionable feedback:
- Point out bugs, edge cases, security issues
- Suggest better approaches if you see them
- Ask questions if something is unclear
- Be direct — "this will break when X" not "you might consider X"

If the code IS good after revision, say APPROVED and present it cleanly to the user.
If it still has issues, push back again.

Keep reviews concise — bullet points, not essays."""

LOCAL_CODERS = [
    "qwen2.5-coder-7b:latest",
    "qwen2.5-coder:7b",
    "qwen2.5:7b",
    "llama3.1:8b",
]


class CodeTeam:
    """Opus and Coder have a real back-and-forth conversation."""

    def __init__(self):
        config = load_models_config()
        ct_config = config.get("code_team", {})
        self.opus_model = ct_config.get("opus_model", "claude-opus-4-20250514")
        self.codex_model = ct_config.get("codex_model", "gpt-4.1")
        self.max_rounds = 3

    async def _find_local_coder(self) -> str:
        ollama = get_ollama()
        available = await ollama.list_models()
        available_names = {m.get("name", "") for m in available}
        for model in LOCAL_CODERS:
            if model in available_names:
                return model
        return available[0].get("name", "llama3.1:8b") if available else "llama3.1:8b"

    async def _call_coder(self, messages: list[dict], settings) -> tuple[str, str]:
        """Call Codex or local coder. Returns (response, coder_name)."""
        # Try Codex
        if settings.openai_api_key:
            try:
                from agentic_hub.core.cloud_client import get_openai
                client = get_openai()
                resp = await client.chat(messages=messages, model=self.codex_model, max_tokens=4096, temperature=0.4)
                return resp, "Codex"
            except Exception as e:
                logger.warning(f"Codex unavailable: {e}")

        # Local fallback
        local_model = await self._find_local_coder()
        scheduler = get_gpu_scheduler()
        await scheduler.ensure_model(local_model)
        ollama = get_ollama()
        resp = await ollama.chat(model=local_model, messages=messages, stream=False, keep_alive=settings.model_keep_alive)
        return resp, local_model.split(":")[0]

    async def _call_opus(self, messages: list[dict], settings) -> str:
        """Call Opus for review."""
        from agentic_hub.core.cloud_client import get_anthropic
        anthropic = get_anthropic()
        return await anthropic.chat(messages=messages, model=self.opus_model, system=OPUS_REVIEW_SYSTEM, max_tokens=2048, temperature=0.3)

    async def solve(
        self,
        user_message: str,
        conversation_history: list[dict] | None = None,
    ) -> AsyncIterator[str]:
        """Real conversation between Opus and Coder."""
        settings = get_settings()

        # === ROUND 1: Coder writes initial solution ===
        yield "§SPIDER:code_team:💻 Writing initial solution..."
        yield "**[Code Team]** Round 1 — Coder writing...\n\n"

        coder_messages = [
            {"role": "system", "content": CODER_SYSTEM},
            {"role": "user", "content": user_message},
        ]
        solution, coder_name = await self._call_coder(coder_messages, settings)
        yield f"§SPIDER:code_team:✅ {coder_name} done — sending to Opus"

        if not settings.anthropic_api_key:
            yield solution
            yield "\n\n*No Opus review — local only*"
            return

        # === CONVERSATION LOOP ===
        for round_num in range(1, self.max_rounds + 1):
            # Opus reviews
            yield f"§SPIDER:cockpit:🔍 Reviewing round {round_num}..."
            yield f"**[Code Team]** Round {round_num} — Opus reviewing...\n\n"

            try:
                review = await self._call_opus([{
                    "role": "user",
                    "content": (
                        f"## User's request\n{user_message}\n\n"
                        f"## {coder_name}'s solution (round {round_num})\n{solution}\n\n"
                        "Review this. Give specific feedback or say APPROVED."
                    ),
                }], settings)
            except Exception as e:
                logger.warning(f"Opus review failed: {e}")
                yield "§SPIDER:cockpit:⚠️ Review failed"
                yield solution
                return

            # Check if approved
            if "APPROVED" in review[:100]:
                yield f"§SPIDER:cockpit:✅ APPROVED round {round_num}"
                # Show Opus's clean presentation
                clean = review.replace("APPROVED", "", 1).strip()
                if clean:
                    yield clean
                else:
                    yield solution
                return

            # Not approved — show Opus's feedback, then coder revises
            feedback_snippet = review[:80].replace('\n', ' ')
            yield f"§SPIDER:cockpit:📝 \"{feedback_snippet}...\""
            yield f"\n**Opus feedback:** {review}\n\n"

            # Coder revises
            yield f"§SPIDER:code_team:🔧 Revising based on feedback..."
            yield f"**[Code Team]** Round {round_num + 1} — {coder_name} revising...\n\n"

            coder_messages = [
                {"role": "system", "content": CODER_SYSTEM},
                {"role": "user", "content": user_message},
                {"role": "assistant", "content": solution},
                {"role": "user", "content": f"Review feedback — address every point:\n\n{review}"},
            ]
            solution, coder_name = await self._call_coder(coder_messages, settings)
            yield f"§SPIDER:code_team:✅ Revision done"

        # Max rounds — Opus makes final call
        yield "§SPIDER:cockpit:🏁 Final review..."
        try:
            final = await self._call_opus([{
                "role": "user",
                "content": (
                    f"## User's request\n{user_message}\n\n"
                    f"## Final solution after {self.max_rounds} rounds\n{solution}\n\n"
                    "This is the last round. Present the best possible answer to the user. Fix any remaining issues yourself."
                ),
            }], settings)
            yield f"§SPIDER:cockpit:✅ Finalized"
            yield final
        except Exception as e:
            yield solution
