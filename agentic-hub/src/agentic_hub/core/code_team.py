"""Opus ↔ Codex adversarial coding agent.

This is NOT a cooperative review. Opus and Codex genuinely debate each other:

Flow:
1. Opus formulates the problem with sharp requirements
2. Codex proposes Solution A
3. Opus proposes its OWN independent Solution B (not a review — a competing solution)
4. Codex critiques BOTH solutions, identifies which is stronger and why
5. Opus makes the final call — picks the best approach, synthesizes, and fills gaps
   that both solutions missed

The key insight: neither model defers to the other. They each bring their own
perspective, disagree openly, and the user gets the result of genuine debate —
not comfortable agreement.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import AsyncIterator

from agentic_hub.config import load_models_config
from agentic_hub.core.cloud_client import get_anthropic, get_openai

logger = logging.getLogger(__name__)


@dataclass
class DebateRound:
    """One round of the Opus ↔ Codex debate."""
    codex_solution: str
    opus_solution: str
    codex_critique: str
    opus_verdict: str


CODEX_SOLVE_SYSTEM = """You are a senior software engineer solving a coding problem.
Write a complete, production-quality solution. No TODOs, no placeholders.
Explain your architectural decisions and tradeoffs BEFORE the code.
Defend your choices — explain WHY this approach over alternatives."""

OPUS_COUNTER_SYSTEM = """You are a senior software architect who has just seen another
engineer's proposed solution to a coding problem. You must now write YOUR OWN
independent solution — a genuinely different approach.

Rules:
- Do NOT simply agree with or tweak the other solution
- Find a meaningfully different approach (different algorithm, different architecture,
  different library, different paradigm)
- If you genuinely believe the same approach is best, you MUST still improve it
  significantly — find edge cases they missed, security holes, performance issues,
  or a cleaner API design
- Explain clearly why YOUR approach is superior
- Write complete, runnable code — no stubs

Your goal is to give the user BETTER OPTIONS, not comfortable agreement."""

CODEX_JUDGE_SYSTEM = """You are a technical lead evaluating TWO competing solutions to
the same problem. Be brutally honest. Do not be diplomatic — be correct.

For each solution, identify:
1. **Strengths** — what does it do well?
2. **Weaknesses** — bugs, edge cases, security issues, performance problems, over-engineering
3. **Blind spots** — what did this solution completely miss?

Then declare a WINNER with your reasoning. If neither is clearly better, say so and
explain what the ideal solution would take from each.

Do NOT say both are good. ONE is better, or both have fatal flaws. Be specific."""

OPUS_SYNTHESIZE_SYSTEM = """You are delivering the final solution to a user's coding request.
You have seen:
- Two competing solutions from different engineers
- An independent technical evaluation comparing them

Your job:
1. Take the STRONGEST elements from both solutions
2. Fix ALL identified weaknesses and blind spots
3. Produce one clean, complete, production-ready solution
4. Be honest about tradeoffs — if there's a genuine choice the user needs to make,
   present both options clearly instead of pretending one is obviously correct
5. If both original solutions had the same flaw, FIX IT — don't inherit shared blind spots

Include the complete, final code. No placeholders. No "exercise for the reader."
Explain your architectural decisions briefly."""


class CodeTeam:
    """Manages the Opus ↔ Codex adversarial coding debate."""

    def __init__(self):
        config = load_models_config()
        ct_config = config.get("code_team", {})
        self.opus_model = ct_config.get("opus_model", "claude-opus-4-20250514")
        self.codex_model = ct_config.get("codex_model", "gpt-4.1")
        self.max_rounds = ct_config.get("max_rounds", 3)

    async def solve(
        self,
        user_message: str,
        conversation_history: list[dict] | None = None,
    ) -> AsyncIterator[str]:
        """Run the adversarial Code Team debate, streaming progress."""
        anthropic = get_anthropic()
        openai_client = get_openai()

        # === STEP 1: Opus formulates the problem sharply ===
        yield "**[Code Team]** 🧠 Opus is analyzing the problem...\n\n"

        formulation_messages = []
        if conversation_history:
            formulation_messages.extend(conversation_history[-4:])
        formulation_messages.append({"role": "user", "content": user_message})

        formulated_task = await anthropic.chat(
            messages=formulation_messages,
            model=self.opus_model,
            system=(
                "Sharpen this coding request into precise requirements. "
                "Add edge cases the user probably didn't think of. "
                "Specify constraints (performance, security, maintainability). "
                "If the request is vague, make reasonable assumptions and state them."
            ),
            max_tokens=1024,
            temperature=0.3,
        )

        # === STEP 2: Codex proposes Solution A ===
        yield "**[Step 1/4]** Codex is writing Solution A...\n\n"

        codex_solution = await openai_client.chat(
            messages=[{"role": "user", "content": formulated_task}],
            model=self.codex_model,
            max_tokens=4096,
            temperature=0.4,
        )

        # === STEP 3: Opus proposes its OWN Solution B (not a review) ===
        yield "**[Step 2/4]** Opus is writing a competing Solution B...\n\n"

        opus_solution = await anthropic.chat(
            messages=[
                {
                    "role": "user",
                    "content": (
                        f"## Problem\n{formulated_task}\n\n"
                        f"## Another engineer's solution (Solution A)\n{codex_solution}\n\n"
                        "Now write YOUR OWN solution. It must be meaningfully different or "
                        "significantly improved. Do not rubber-stamp their approach."
                    ),
                }
            ],
            model=self.opus_model,
            system=OPUS_COUNTER_SYSTEM,
            max_tokens=4096,
            temperature=0.5,
        )

        # === STEP 4: Codex judges both solutions (independent evaluation) ===
        yield "**[Step 3/4]** Codex is evaluating both solutions...\n\n"

        codex_critique = await openai_client.chat(
            messages=[
                {
                    "role": "user",
                    "content": (
                        f"## Original Problem\n{formulated_task}\n\n"
                        f"## Solution A (Engineer 1)\n{codex_solution}\n\n"
                        f"## Solution B (Engineer 2)\n{opus_solution}\n\n"
                        "Evaluate both solutions. Be brutally honest. Declare a winner."
                    ),
                }
            ],
            model=self.codex_model,
            max_tokens=2048,
            temperature=0.3,
        )

        # === STEP 5: Opus synthesizes the final answer ===
        yield "**[Step 4/4]** Opus is synthesizing the best solution...\n\n"

        final_response = await anthropic.chat(
            messages=[
                {
                    "role": "user",
                    "content": (
                        f"## User's original request\n{user_message}\n\n"
                        f"## Sharpened requirements\n{formulated_task}\n\n"
                        f"## Solution A (Codex)\n{codex_solution}\n\n"
                        f"## Solution B (Opus)\n{opus_solution}\n\n"
                        f"## Independent evaluation\n{codex_critique}\n\n"
                        "Synthesize the BEST possible solution. Take the strongest "
                        "elements from both. Fix all identified weaknesses."
                    ),
                }
            ],
            model=self.opus_model,
            system=OPUS_SYNTHESIZE_SYSTEM,
            max_tokens=4096,
            temperature=0.3,
        )

        # === Show the debate summary + final answer ===
        yield "---\n\n"
        yield "**[Debate Complete]** Two independent solutions were written, "
        yield "evaluated, and synthesized.\n\n"
        yield final_response
