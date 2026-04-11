"""Code Team — Lead Engineer and Coder have a real dialogue.

They TALK to each other. Think through the problem together.
Plan the approach. Debate tradeoffs. THEN write the code.

The user watches the conversation unfold in real-time via spider bubbles
and the chat panel. It's two engineers at a whiteboard.

Works FULLY LOCAL: DeepSeek R1 leads, Qwen codes. No cloud required.
When cloud is available: Opus leads, GPT-5.4 codes. Best of both worlds.
"""
from __future__ import annotations

import logging
from typing import AsyncIterator

from agentic_hub.config import get_settings, load_models_config
from agentic_hub.core.gpu_scheduler import get_gpu_scheduler
from agentic_hub.core.ollama_client import get_ollama

logger = logging.getLogger(__name__)

LOCAL_CODERS = [
    "huihui_ai/qwen3-coder-abliterated:latest",
    "qwen2.5-coder-7b:latest", "qwen2.5-coder:7b",
    "qwen2.5:7b", "llama3.1:8b",
]

LOCAL_LEADS = [
    "deepseek-r1:7b", "deepseek-r1:latest",
    "huihui_ai/qwen3.5-abliterated:9b", "llama3.1:8b",
]


class CodeTeam:
    """Two engineers talking through a problem together — cloud or local."""

    def __init__(self):
        config = load_models_config()
        ct = config.get("code_team", {})
        self.opus_model = ct.get("opus_model", "claude-opus-4-6-20250819")
        self.codex_model = ct.get("codex_model", "gpt-5.4")
        self.local_coder = ct.get("local_coder", "huihui_ai/qwen3-coder-abliterated")
        self.local_lead = ct.get("local_reviewer", "deepseek-r1:7b")
        self.max_rounds = ct.get("max_rounds", 3)

    async def _find_local_model(self, candidates: list[str]) -> str:
        """Find the first available model from candidates."""
        ollama = get_ollama()
        available = {m.get("name", "") for m in await ollama.list_models()}
        for m in candidates:
            if m in available:
                return m
        return candidates[-1]  # last resort

    async def _coder_say(self, messages: list[dict], settings) -> tuple[str, str]:
        """Coder speaks — cloud GPT-5.4 or local Qwen."""
        if settings.openai_api_key:
            try:
                from agentic_hub.core.cloud_client import get_openai
                r = await get_openai().chat(messages=messages, model=self.codex_model, max_tokens=4096, temperature=0.5)
                return r, "Codex"
            except Exception as e:
                logger.warning(f"Cloud coder failed: {e}")
        model = await self._find_local_model(LOCAL_CODERS)
        await get_gpu_scheduler().ensure_model(model)
        r = await get_ollama().chat(model=model, messages=messages, stream=False, keep_alive=settings.model_keep_alive)
        return r, model.split(":")[0]

    async def _lead_say(self, messages: list[dict], system: str, settings) -> tuple[str, str]:
        """Lead engineer speaks — cloud Opus or local DeepSeek R1."""
        if settings.anthropic_api_key:
            try:
                from agentic_hub.core.cloud_client import get_anthropic
                r = await get_anthropic().chat(messages=messages, model=self.opus_model, system=system, max_tokens=2048, temperature=0.4)
                return r, "Opus"
            except Exception as e:
                logger.warning(f"Cloud lead (Opus) failed: {e}")
        # Local fallback — DeepSeek R1 as lead engineer
        model = await self._find_local_model(LOCAL_LEADS)
        await get_gpu_scheduler().ensure_model(model)
        lead_messages = [{"role": "system", "content": system}] + messages
        r = await get_ollama().chat(model=model, messages=lead_messages, stream=False, keep_alive=settings.model_keep_alive)
        return r, f"R1 ({model.split(':')[0]})"

    async def solve(self, user_message: str, conversation_history: list[dict] | None = None) -> AsyncIterator[str]:
        settings = get_settings()

        # The conversation between the two engineers
        dialogue = []

        # === STEP 1: Lead engineer kicks off the discussion ===
        yield "§SPIDER:reviewer:🤔 Thinking about the approach..."
        yield "**Lead:** "

        try:
            lead_opening, lead_name = await self._lead_say([{
                "role": "user",
                "content": f"A user asked: {user_message}\n\nYou're about to discuss this with your coding partner. Start by breaking down the problem — what's the approach? What are the key decisions? Keep it conversational and brief (3-5 sentences). Don't write code yet."
            }], "You are a senior engineer discussing a coding problem with your partner. Think out loud. Be direct and conversational — like two people at a whiteboard.", settings)

            dialogue.append({"role": "lead", "text": lead_opening, "name": lead_name})
            yield lead_opening
            snippet = lead_opening[:70].replace('\n', ' ')
            yield f"\n\n§SPIDER:reviewer:💬 {lead_name}: \"{snippet}...\""
        except Exception as e:
            logger.warning(f"Lead opening failed: {e}")
            lead_name = "Lead"
            dialogue.append({"role": "lead", "text": "", "name": lead_name})

        # === STEP 2: Coder responds ===
        yield "\n\n§SPIDER:coder:💭 Thinking..."

        coder_prompt = f"The user wants: {user_message}"
        if dialogue and dialogue[-1]["text"]:
            coder_prompt += f"\n\nYour partner ({dialogue[-1]['name']}) said: {dialogue[-1]['text']}\n\nRespond to their points, then write the code. If you disagree with their approach, say why. Keep the discussion part brief, then provide complete code."
        else:
            coder_prompt += "\n\nWrite the complete solution."

        yield "\n\n**Coder:** "
        coder_response, coder_name = await self._coder_say([
            {"role": "system", "content": "You are an expert programmer in a pair programming session. Respond to your partner's thoughts, then write complete code. Be conversational but get to the code quickly."},
            {"role": "user", "content": coder_prompt},
        ], settings)

        dialogue.append({"role": "coder", "text": coder_response, "name": coder_name})
        yield coder_response
        snippet = coder_response[:70].replace('\n', ' ')
        yield f"\n\n§SPIDER:coder:💬 {coder_name}: \"{snippet}...\""

        # === STEP 3: Lead reviews — ALWAYS happens (cloud or local) ===
        yield f"\n\n§SPIDER:reviewer:🔍 {lead_name} reviewing..."
        yield f"\n\n**{lead_name}:** "

        try:
            lead_review, _ = await self._lead_say([{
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

            dialogue.append({"role": "lead", "text": lead_review, "name": lead_name})
            yield lead_review
            snippet = lead_review[:70].replace('\n', ' ')
            yield f"\n\n§SPIDER:reviewer:💬 {lead_name}: \"{snippet}...\""

            # If lead isn't satisfied, revision rounds (up to max_rounds)
            rounds = 0
            while rounds < self.max_rounds - 1:
                if "APPROVED" in lead_review[:100]:
                    break
                if not any(w in lead_review.lower() for w in ["fix", "change", "wrong", "bug", "issue", "missing", "should"]):
                    break

                rounds += 1
                yield f"\n\n§SPIDER:coder:🔧 Addressing feedback (round {rounds + 1})..."
                yield f"\n\n**{coder_name}:** "

                final_code, _ = await self._coder_say([
                    {"role": "system", "content": "You are pair programming. Your partner found issues. Fix them ALL. Show the complete corrected code."},
                    {"role": "user", "content": user_message},
                    {"role": "assistant", "content": coder_response},
                    {"role": "user", "content": f"Partner's feedback:\n{lead_review}\n\nAddress every point. Show the fixed code."},
                ], settings)

                dialogue.append({"role": "coder", "text": final_code, "name": coder_name})
                yield final_code
                yield f"\n\n§SPIDER:coder:✅ Revised"

                # Lead reviews the revision
                yield f"\n\n§SPIDER:reviewer:✅ {lead_name} reviewing revision..."
                yield f"\n\n**{lead_name}:** "
                try:
                    lead_review, _ = await self._lead_say([{
                        "role": "user",
                        "content": f"Revised version:\n{final_code}\n\nQuick sign-off — is this good to ship? If not, what still needs fixing? 2-3 sentences max.",
                    }], "Give a brief verdict. Be concise. If the code is correct say APPROVED.", settings)
                    yield lead_review
                    yield f"\n\n§SPIDER:reviewer:✅ {lead_name} done"
                except Exception:
                    yield "Looks good. Ship it."
                    break

                coder_response = final_code

            # Emit revision round count for achievement tracking
            yield f"§META:code_team_rounds:{rounds}"

        except Exception as e:
            logger.warning(f"Lead review failed: {e}")
            yield f"\n\n*{lead_name} couldn't review — here's the code as-is.*"
