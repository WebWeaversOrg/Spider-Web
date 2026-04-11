"""Cloud API wrappers for Anthropic (Claude), OpenAI (GPT), DeepSeek, Google (Gemini), and xAI (Grok)."""
from __future__ import annotations

import json as _json
import logging
from typing import AsyncIterator

import anthropic
import openai

from agentic_hub.config import get_settings
from agentic_hub.core.tools.llm_response import LLMResponse, ToolCall

logger = logging.getLogger(__name__)


class AnthropicClient:
    """Async wrapper for Claude API."""

    def __init__(self):
        settings = get_settings()
        self._client = anthropic.AsyncAnthropic(api_key=settings.anthropic_api_key)

    async def chat(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-6-20250819",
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

    async def chat_completion(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-6-20250819",
        system: str = "",
        tools: list[dict] | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
    ) -> LLMResponse:
        """Chat with structured response — supports tool calling and returns metadata."""
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": messages,
        }
        if system:
            kwargs["system"] = system
        if tools:
            kwargs["tools"] = tools

        resp = await self._client.messages.create(**kwargs)

        text_parts = []
        tool_calls = []
        for block in resp.content:
            if block.type == "text":
                text_parts.append(block.text)
            elif block.type == "tool_use":
                tool_calls.append(ToolCall(
                    name=block.name,
                    arguments=block.input if isinstance(block.input, dict) else {},
                    call_id=block.id,
                ))

        return LLMResponse(
            text="\n".join(text_parts),
            tool_calls=tool_calls,
            tokens_in=resp.usage.input_tokens if resp.usage else 0,
            tokens_out=resp.usage.output_tokens if resp.usage else 0,
            model=model,
            provider="anthropic",
        )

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
            model="claude-opus-4-6-20250819",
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

    _provider_name: str = "openai"

    def __init__(self):
        settings = get_settings()
        self._client = openai.AsyncOpenAI(api_key=settings.openai_api_key)

    async def chat(
        self,
        messages: list[dict],
        model: str = "gpt-5.4",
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

    async def chat_completion(
        self,
        messages: list[dict],
        model: str = "gpt-5.4",
        tools: list[dict] | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
    ) -> LLMResponse:
        """Chat with structured response — supports tool calling and returns metadata."""
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": messages,
        }
        if tools:
            kwargs["tools"] = tools

        resp = await self._client.chat.completions.create(**kwargs)
        msg = resp.choices[0].message

        tool_calls = []
        if msg.tool_calls:
            for tc in msg.tool_calls:
                args = tc.function.arguments
                if isinstance(args, str):
                    try:
                        args = _json.loads(args)
                    except _json.JSONDecodeError:
                        args = {"raw": args}
                tool_calls.append(ToolCall(
                    name=tc.function.name,
                    arguments=args,
                    call_id=tc.id or "",
                ))

        return LLMResponse(
            text=msg.content or "",
            tool_calls=tool_calls,
            tokens_in=resp.usage.prompt_tokens if resp.usage else 0,
            tokens_out=resp.usage.completion_tokens if resp.usage else 0,
            model=model,
            provider=self._provider_name,
        )

    async def _stream(self, kwargs: dict) -> AsyncIterator[str]:
        kwargs["stream"] = True
        stream = await self._client.chat.completions.create(**kwargs)
        async for chunk in stream:
            if chunk.choices and chunk.choices[0].delta.content:
                yield chunk.choices[0].delta.content


class DeepSeekClient(OpenAIClient):
    """DeepSeek API — OpenAI-compatible."""
    _provider_name = "deepseek"
    def __init__(self):
        settings = get_settings()
        self._client = openai.AsyncOpenAI(
            api_key=getattr(settings, 'deepseek_api_key', '') or '',
            base_url="https://api.deepseek.com",
        )


class XAIClient(OpenAIClient):
    """xAI Grok API — OpenAI-compatible."""
    _provider_name = "xai"
    def __init__(self):
        settings = get_settings()
        self._client = openai.AsyncOpenAI(
            api_key=getattr(settings, 'xai_api_key', '') or '',
            base_url="https://api.x.ai/v1",
        )


class GoogleClient:
    """Google Gemini API."""
    def __init__(self):
        settings = get_settings()
        self._api_key = getattr(settings, 'google_api_key', '') or ''

    async def chat(self, messages: list[dict], model: str = "gemini-3.1-pro",
                   max_tokens: int = 4096, temperature: float = 0.7, stream: bool = False) -> str:
        import httpx
        # Convert messages to Gemini format
        contents = []
        system_text = ""
        for m in messages:
            if m["role"] == "system":
                system_text += m["content"] + "\n"
            else:
                role = "user" if m["role"] == "user" else "model"
                contents.append({"role": role, "parts": [{"text": m["content"]}]})

        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={self._api_key}"
        body = {"contents": contents, "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens}}
        if system_text:
            body["systemInstruction"] = {"parts": [{"text": system_text}]}

        async with httpx.AsyncClient(timeout=120) as client:
            resp = await client.post(url, json=body)
            resp.raise_for_status()
            data = resp.json()
            return data["candidates"][0]["content"]["parts"][0]["text"]

    async def chat_completion(
        self,
        messages: list[dict],
        model: str = "gemini-3.1-pro",
        tools: list[dict] | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
    ) -> LLMResponse:
        """Chat with structured response — supports Gemini function calling."""
        import httpx
        contents = []
        system_text = ""
        for m in messages:
            if m["role"] == "system":
                system_text += m["content"] + "\n"
            else:
                role = "user" if m["role"] == "user" else "model"
                contents.append({"role": role, "parts": [{"text": m["content"]}]})

        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={self._api_key}"
        body = {"contents": contents, "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens}}
        if system_text:
            body["systemInstruction"] = {"parts": [{"text": system_text}]}
        if tools:
            # Convert OpenAI-format tools to Gemini format
            gemini_funcs = []
            for t in tools:
                fn = t.get("function", t)
                gemini_funcs.append({
                    "name": fn["name"],
                    "description": fn.get("description", ""),
                    "parameters": fn.get("parameters", {}),
                })
            body["tools"] = [{"functionDeclarations": gemini_funcs}]

        async with httpx.AsyncClient(timeout=120) as client:
            resp = await client.post(url, json=body)
            resp.raise_for_status()
            data = resp.json()

        candidate = data["candidates"][0]["content"]
        text_parts = []
        tool_calls = []
        for part in candidate.get("parts", []):
            if "text" in part:
                text_parts.append(part["text"])
            elif "functionCall" in part:
                fc = part["functionCall"]
                tool_calls.append(ToolCall(
                    name=fc["name"],
                    arguments=fc.get("args", {}),
                ))

        usage = data.get("usageMetadata", {})
        return LLMResponse(
            text="\n".join(text_parts),
            tool_calls=tool_calls,
            tokens_in=usage.get("promptTokenCount", 0),
            tokens_out=usage.get("candidatesTokenCount", 0),
            model=model,
            provider="google",
        )


# Singletons
_anthropic: AnthropicClient | None = None
_openai: OpenAIClient | None = None
_deepseek: DeepSeekClient | None = None
_xai: XAIClient | None = None
_google: GoogleClient | None = None


def get_anthropic() -> AnthropicClient:
    global _anthropic
    if _anthropic is None: _anthropic = AnthropicClient()
    return _anthropic

def get_openai() -> OpenAIClient:
    global _openai
    if _openai is None: _openai = OpenAIClient()
    return _openai

def get_deepseek() -> DeepSeekClient:
    global _deepseek
    if _deepseek is None: _deepseek = DeepSeekClient()
    return _deepseek

def get_xai() -> XAIClient:
    global _xai
    if _xai is None: _xai = XAIClient()
    return _xai

def get_google() -> GoogleClient:
    global _google
    if _google is None: _google = GoogleClient()
    return _google


def get_cloud_client(provider: str):
    """Get the right client for a provider."""
    if provider == "anthropic": return get_anthropic()
    if provider == "openai": return get_openai()
    if provider == "deepseek": return get_deepseek()
    if provider == "xai": return get_xai()
    if provider == "google": return get_google()
    return None
