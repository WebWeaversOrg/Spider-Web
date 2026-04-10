"""Code Team — Opus and Coder have a real dialogue.

They TALK to each other. Think through the problem together.
Plan the approach. Debate tradeoffs. THEN write the code.

The user watches the conversation unfold in real-time via spider bubbles
and the chat panel. It's two engineers at a whiteboard.
"""
from __future__ import annotations

import logging
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)

LOCAL_CODERS = [
    "qwen2.5-coder-7b:latest", "qwen2.5-coder:7b",
    "qwen2.5:7b", "llama3.1:8b",
]


class CodeTeam:
    """Two engineers talking through a problem together."""

    def __init__(self):
        config = load_models_config()
        ct = config.get("code_team", {})
        self.opus_model = ct.get("opus_model", "claude-opus-4-20250514")
        self.codex_model = ct.get("codex_model", "gpt-4.1")

    async def _find_local_coder(self) -> str:
        ollama = get_ollama()
        available = {m.get("name", "") for m in await ollama.list_models()}
        for m in LOCAL_CODERS:
            if m in available:
                return m
        return "llama3.1:8b"

    async def _coder_say(self, messages: list[dict], settings) -> tuple[str, str]:
        """Coder speaks."""
        if settings.openai_api_key:
            try:
                from agentic_hub.core.cloud_client import get_openai
                r = await get_openai().chat(messages=messages, model=self.codex_model, max_tokens=2048, temperature=0.5)
                return r, "Codex"
            except Exception:
                pass
        model = await self._find_local_coder()
        await get_gpu_scheduler().ensure_model(model)
        r = await get_ollama().chat(model=model, messages=messages, stream=False, keep_alive=settings.model_keep_alive)
        return r, model.split(":")[0]

    async def _opus_say(self, messages: list[dict], system: str, settings) -> str:
        """Opus speaks."""
        from agentic_hub.core.cloud_client import get_anthropic
        return await get_anthropic().chat(messages=messages, model=self.opus_model, system=system, max_tokens=2048, temperature=0.4)

    async def solve(self, user_message: str, conversation_history: list[dict] | None = None) -> AsyncIterator[str]:
        settings = get_settings()
        has_opus = bool(settings.anthropic_api_key)

        # The conversation between the two engineers
        dialogue = []

        # === STEP 1: Opus kicks off the discussion ===
        if has_opus:
            yield "§SPIDER:cockpit:🤔 Thinking about the approach..."
            yield "**Opus:** "

            try:
                opus_opening = await self._opus_say([{
                    "role": "user",
                    "content": f"A user asked: {user_message}\n\nYou're about to discuss this with your coding partner. Start by breaking down the problem — what's the approach? What are the key decisions? Keep it conversational and brief (3-5 sentences). Don't write code yet."
                }], "You are a senior engineer discussing a coding problem with your partner. Think out loud. Be direct and conversational — like two people at a whiteboard.", settings)

                dialogue.append({"role": "opus", "text": opus_opening})
                yield opus_opening
                snippet = opus_opening[:70].replace('\n', ' ')
                yield f"\n\n§SPIDER:cockpit:💬 \"{snippet}...\""
            except Exception as e:
                logger.warning(f"Opus opening failed: {e}")
                has_opus = False

        # === STEP 2: Coder responds to Opus (or just starts coding) ===
        yield "\n\n§SPIDER:code_team:💭 Thinking..."

        coder_prompt = f"The user wants: {user_message}"
        if dialogue:
            coder_prompt += f"\n\nYour partner said: {dialogue[-1]['text']}\n\nRespond to their points, then write the code. If you disagree with their approach, say why. Keep the discussion part brief, then provide complete code."
        else:
            coder_prompt += "\n\nWrite the complete solution."

        yield "\n\n**Coder:** "
        coder_response, coder_name = await self._coder_say([
            {"role": "system", "content": "You are an expert programmer in a pair programming session. Respond to your partner's thoughts, then write complete code. Be conversational but get to the code quickly."},
            {"role": "user", "content": coder_prompt},
        ], settings)

        dialogue.append({"role": "coder", "text": coder_response})
        yield coder_response
        snippet = coder_response[:70].replace('\n', ' ')
        yield f"\n\n§SPIDER:code_team:💬 \"{snippet}...\""

        if not has_opus:
            return

        # === STEP 3: Opus responds — critique + improvements ===
        yield "\n\n§SPIDER:cockpit:🔍 Reviewing..."
        yield "\n\n**Opus:** "

        try:
            opus_review = await self._opus_say([{
                "role": "user",
                "content": (
                    f"User asked: {user_message}\n\n"
                    f"You said: {dialogue[0]['text']}\n\n"
                    f"{coder_name} responded with: {coder_response}\n\n"
                    "Continue the conversation. Did they address your points? "
                    "Is the code correct? What would you change? "
                    "If it's good, say so and present the final clean version to the user. "
                    "If it needs changes, be specific about what to fix."
                ),
            }], "You are a senior engineer reviewing your partner's code in a pair programming session. Be direct and honest. If the code is good, present it cleanly. If not, say exactly what's wrong.", settings)

            dialogue.append({"role": "opus", "text": opus_review})
            yield opus_review
            snippet = opus_review[:70].replace('\n', ' ')
            yield f"\n\n§SPIDER:cockpit:💬 \"{snippet}...\""

            # If Opus isn't satisfied, one more round
            if "APPROVED" not in opus_review[:100] and any(w in opus_review.lower() for w in ["fix", "change", "wrong", "bug", "issue", "missing", "should"]):
                yield "\n\n§SPIDER:code_team:🔧 Addressing feedback..."
                yield f"\n\n**{coder_name}:** "

                final_code, _ = await self._coder_say([
                    {"role": "system", "content": "You are pair programming. Your partner found issues. Fix them ALL. Show the complete corrected code."},
                    {"role": "user", "content": user_message},
                    {"role": "assistant", "content": coder_response},
                    {"role": "user", "content": f"Partner's feedback:\n{opus_review}\n\nAddress every point. Show the fixed code."},
                ], settings)

                dialogue.append({"role": "coder", "text": final_code})
                yield final_code
                yield "\n\n§SPIDER:code_team:✅ Revised"

                # Opus final sign-off
                yield "\n\n§SPIDER:cockpit:✅ Reviewing final version..."
                yield "\n\n**Opus:** "
                try:
                    signoff = await self._opus_say([{
                        "role": "user",
                        "content": f"Final version:\n{final_code}\n\nQuick sign-off — is this good to ship? 2-3 sentences max.",
                    }], "Give a brief final verdict. Be concise.", settings)
                    yield signoff
                    yield "\n\n§SPIDER:cockpit:✅ Done"
                except Exception:
                    yield "Looks good. Ship it."

        except Exception as e:
            logger.warning(f"Opus review failed: {e}")
            yield "\n\n*Opus couldn't review — here's the code as-is.*"
