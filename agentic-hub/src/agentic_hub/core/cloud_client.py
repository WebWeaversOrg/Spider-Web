"""Cloud API wrappers for Anthropic (Claude) and OpenAI (Codex/GPT)."""
from __future__ import annotations

import logging
from typing import AsyncIterator

import anthropic
import openai

from agentic_hub.config import get_settings

logger = logging.getLogger(__name__)


class AnthropicClient:
    """Async wrapper for Claude API."""

    def __init__(self):
        settings = get_settings()
        self._client = anthropic.AsyncAnthropic(api_key=settings.anthropic_api_key)

    async def chat(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-20250514",
        system: str = "",
        max_tokens: int = 4096,
        temperature: float = 0.7,
        stream: bool = False,
    ) -> str | AsyncIterator[str]:
        """Send a chat completion to Claude."""
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": messages,
        }
        if system:
            kwargs["system"] = system

        if not stream:
            resp = await self._client.messages.create(**kwargs)
            return resp.content[0].text

        return self._stream(kwargs)

    async def _stream(self, kwargs: dict) -> AsyncIterator[str]:
        kwargs["stream"] = True
        async with self._client.messages.stream(**kwargs) as stream:
            async for text in stream.text_stream:
                yield text

    async def classify(
        self,
        user_input: str,
        conversation_context: list[dict] | None = None,
    ) -> dict:
        """Use Opus as a lightweight classifier. Returns routing decision."""
        system_prompt = """You are a task router. Classify the user's request into exactly ONE category.
Return ONLY a JSON object with these fields:
- "route": one of "code", "research", "automate", "chat", "direct"
- "reason": one sentence explaining why
- "complexity": "low", "medium", or "high"

Route definitions:
- "code": Writing, editing, debugging, refactoring, or reviewing code
- "research": Looking up information, summarizing documents, analyzing data, answering factual questions
- "automate": Git operations, file management, shell commands, DevOps tasks, system administration
- "chat": General conversation, brainstorming, creative writing, thinking through problems
- "direct": Simple clarifications, greetings, or meta-questions about this system

Return ONLY valid JSON, no markdown fences."""

        messages = []
        if conversation_context:
            # Include last 2 messages for context
            messages.extend(conversation_context[-2:])
        messages.append({"role": "user", "content": user_input})

        resp = await self._client.messages.create(
            model="claude-opus-4-20250514",
            max_tokens=256,
            temperature=0.0,
            system=system_prompt,
            messages=messages,
        )

        import json
        text = resp.content[0].text.strip()
        # Handle potential markdown fencing
        if text.startswith("```"):
            text = text.split("\n", 1)[1].rsplit("```", 1)[0].strip()
        return json.loads(text)


class OpenAIClient:
    """Async wrapper for OpenAI API (Codex/GPT)."""

    def __init__(self):
        settings = get_settings()
        self._client = openai.AsyncOpenAI(api_key=settings.openai_api_key)

    async def chat(
        self,
        messages: list[dict],
        model: str = "gpt-4.1",
        max_tokens: int = 4096,
        temperature: float = 0.7,
        stream: bool = False,
    ) -> str | AsyncIterator[str]:
        """Send a chat completion to OpenAI."""
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": messages,
        }

        if not stream:
            resp = await self._client.chat.completions.create(**kwargs)
            return resp.choices[0].message.content

        return self._stream(kwargs)

    async def _stream(self, kwargs: dict) -> AsyncIterator[str]:
        kwargs["stream"] = True
        stream = await self._client.chat.completions.create(**kwargs)
        async for chunk in stream:
            if chunk.choices and chunk.choices[0].delta.content:
                yield chunk.choices[0].delta.content


# Singletons
_anthropic: AnthropicClient | None = None
_openai: OpenAIClient | None = None


def get_anthropic() -> AnthropicClient:
    global _anthropic
    if _anthropic is None:
        _anthropic = AnthropicClient()
    return _anthropic


def get_openai() -> OpenAIClient:
    global _openai
    if _openai is None:
        _openai = OpenAIClient()
    return _openai
