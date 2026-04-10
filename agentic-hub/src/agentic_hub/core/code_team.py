"""Opus ↔ Codex collaborative coding agent.

Flow:
1. Opus formulates the coding problem with context
2. Codex proposes a solution
3. Opus reviews/critiques the solution
4. Iterate up to max_rounds
5. Opus presents the verified final result to the user
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import AsyncIterator

from agentic_hub.config import load_models_config
from agentic_hub.core.cloud_client import get_anthropic, get_openai

logger = logging.getLogger(__name__)


@dataclass
class CodeRound:
    """One round of the Opus ↔ Codex conversation."""
    round_num: int
    codex_proposal: str
    opus_review: str
    approved: bool


@dataclass
class CodeTeamResult:
    """Final result from the Code Team collaboration."""
    final_response: str
    rounds: list[CodeRound] = field(default_factory=list)
    total_rounds: int = 0


CODEX_SYSTEM = """You are an expert software engineer. Given a coding task, propose a clear,
complete, production-quality solution. Include the full code — never leave TODOs or placeholders.
Explain your approach briefly before the code. If the reviewer has feedback, revise accordingly."""

OPUS_REVIEW_SYSTEM = """You are a senior code reviewer verifying a proposed solution.
Evaluate for:
1. Correctness — does it solve the stated problem?
2. Edge cases — are they handled?
3. Code quality — clean, readable, follows best practices?
4. Security — no vulnerabilities?

If the solution is GOOD, respond with exactly: APPROVED
Then provide the final polished response to present to the user (include the code).

If the solution needs CHANGES, explain what's wrong and what to fix. Do NOT say APPROVED."""

OPUS_FORMULATE_SYSTEM = """You are preparing a coding task for another AI developer.
Take the user's request and add any clarifying context needed to produce a great solution.
Be specific about requirements, constraints, and expected behavior.
If the user's request is already clear, pass it through with minimal additions."""


class CodeTeam:
    """Manages the Opus ↔ Codex collaborative coding process."""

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
        """Run the full Code Team collaboration, streaming progress to user."""
        anthropic = get_anthropic()
        openai_client = get_openai()

        # Step 1: Opus formulates the problem
        yield "**[Code Team]** Opus is analyzing the problem...\n\n"

        formulation_messages = []
        if conversation_history:
            formulation_messages.extend(conversation_history[-4:])
        formulation_messages.append({"role": "user", "content": user_message})

        formulated_task = await anthropic.chat(
            messages=formulation_messages,
            model=self.opus_model,
            system=OPUS_FORMULATE_SYSTEM,
            max_tokens=1024,
            temperature=0.3,
        )

        rounds: list[CodeRound] = []

        for round_num in range(1, self.max_rounds + 1):
            # Step 2: Codex proposes solution
            yield f"**[Round {round_num}/{self.max_rounds}]** Codex is writing code...\n\n"

            codex_messages = [{"role": "user", "content": formulated_task}]
            if rounds:
                # Include previous review feedback
                last = rounds[-1]
                codex_messages.append({"role": "assistant", "content": last.codex_proposal})
                codex_messages.append({
                    "role": "user",
                    "content": f"Review feedback — please revise:\n\n{last.opus_review}",
                })

            codex_response = await openai_client.chat(
                messages=codex_messages,
                model=self.codex_model,
                max_tokens=4096,
                temperature=0.4,
            )

            # Step 3: Opus reviews
            yield f"**[Round {round_num}/{self.max_rounds}]** Opus is reviewing...\n\n"

            review_messages = [
                {
                    "role": "user",
                    "content": (
                        f"## Original request\n{user_message}\n\n"
                        f"## Proposed solution\n{codex_response}\n\n"
                        "Review this solution. If it's good, say APPROVED and present the final answer. "
                        "If not, explain what needs to change."
                    ),
                }
            ]

            opus_review = await anthropic.chat(
                messages=review_messages,
                model=self.opus_model,
                system=OPUS_REVIEW_SYSTEM,
                max_tokens=4096,
                temperature=0.3,
            )

            approved = "APPROVED" in opus_review[:50]
            rounds.append(CodeRound(
                round_num=round_num,
                codex_proposal=codex_response,
                opus_review=opus_review,
                approved=approved,
            ))

            if approved:
                # Strip the APPROVED prefix and yield the final response
                final = opus_review.replace("APPROVED", "", 1).strip()
                yield f"**[Verified in {round_num} round(s)]**\n\n{final}"
                return

        # Max rounds reached — present Opus's best judgment
        yield f"**[Max rounds reached]** Presenting best solution:\n\n"
        final_messages = [
            {
                "role": "user",
                "content": (
                    f"## Original request\n{user_message}\n\n"
                    f"## Latest proposal\n{rounds[-1].codex_proposal}\n\n"
                    f"## Your review\n{rounds[-1].opus_review}\n\n"
                    "Present the best possible answer to the user, incorporating your feedback."
                ),
            }
        ]
        final_response = await anthropic.chat(
            messages=final_messages,
            model=self.opus_model,
            system="Present a polished, complete response to the user's coding request.",
            max_tokens=4096,
            temperature=0.3,
        )
        yield final_response
