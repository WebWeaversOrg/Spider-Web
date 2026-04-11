"""Async HTTP client for the Ollama REST API."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator

import httpx

from agentic_hub.config import get_settings
from agentic_hub.core.tools.llm_response import LLMResponse, ToolCall


class OllamaClient:
    def __init__(self, base_url: str | None = None):
        self.base_url = base_url or get_settings().ollama_base_url
        self._client: httpx.AsyncClient | None = None

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                base_url=self.base_url,
                timeout=httpx.Timeout(connect=10.0, read=120.0, write=10.0, pool=10.0),
            )
        return self._client

    async def close(self):
        if self._client and not self._client.is_closed:
            await self._client.aclose()

    async def chat(
        self,
        model: str,
        messages: list[dict],
        stream: bool = False,
        keep_alive: str = "10m",
        temperature: float = 0.7,
        num_ctx: int = 4096,
    ) -> str | AsyncIterator[str]:
        """Send a chat completion. Returns full text or async token stream."""
        client = await self._get_client()
        payload = {
            "model": model,
            "messages": messages,
            "stream": stream,
            "keep_alive": keep_alive,
            "options": {
                "temperature": temperature,
                "num_ctx": num_ctx,
            },
        }

        if not stream:
            resp = await client.post("/api/chat", json=payload)
            resp.raise_for_status()
            data = resp.json()
            return data["message"]["content"]

        return self._stream_chat(client, payload)

    async def _stream_chat(
        self, client: httpx.AsyncClient, payload: dict
    ) -> AsyncIterator[str]:
        """Stream tokens from Ollama chat endpoint."""
        async with client.stream("POST", "/api/chat", json=payload) as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line:
                    continue
                data = json.loads(line)
                if content := data.get("message", {}).get("content", ""):
                    yield content
                if data.get("done", False):
                    return

    async def chat_completion(
        self,
        model: str,
        messages: list[dict],
        tools: list[dict] | None = None,
        keep_alive: str = "10m",
        temperature: float = 0.7,
        num_ctx: int = 4096,
    ) -> LLMResponse:
        """Chat with structured response — supports tool calling and returns metadata.

        When tools are provided, Ollama uses native tool calling (OpenAI-compatible format).
        Returns LLMResponse with text, tool_calls, and token counts.
        """
        client = await self._get_client()
        payload = {
            "model": model,
            "messages": messages,
            "stream": False,
            "keep_alive": keep_alive,
            "options": {"temperature": temperature, "num_ctx": num_ctx},
        }
        if tools:
            payload["tools"] = tools

        start = time.monotonic()
        resp = await client.post("/api/chat", json=payload)
        resp.raise_for_status()
        data = resp.json()
        elapsed_ms = int((time.monotonic() - start) * 1000)

        msg = data.get("message", {})
        text = msg.get("content", "")

        # Parse tool calls from Ollama's native format
        tool_calls = []
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            args = fn.get("arguments", {})
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except json.JSONDecodeError:
                    args = {"raw": args}
            tool_calls.append(ToolCall(
                name=fn.get("name", ""),
                arguments=args,
            ))

        return LLMResponse(
            text=text,
            tool_calls=tool_calls,
            tokens_in=data.get("prompt_eval_count", 0),
            tokens_out=data.get("eval_count", 0),
            model=model,
            provider="ollama",
        )

    async def list_models(self) -> list[dict]:
        """List locally available models."""
        client = await self._get_client()
        resp = await client.get("/api/tags")
        resp.raise_for_status()
        return resp.json().get("models", [])

    async def get_running_models(self) -> list[dict]:
        """Check which models are currently loaded in memory."""
        client = await self._get_client()
        resp = await client.get("/api/ps")
        resp.raise_for_status()
        return resp.json().get("models", [])

    async def pull_model(self, model_name: str) -> AsyncIterator[str]:
        """Pull a model, streaming progress updates."""
        client = await self._get_client()
        payload = {"name": model_name, "stream": True}
        async with client.stream("POST", "/api/pull", json=payload) as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line:
                    continue
                data = json.loads(line)
                status = data.get("status", "")
                if "completed" in data and "total" in data:
                    pct = int(data["completed"] / data["total"] * 100) if data["total"] else 0
                    yield f"{status} {pct}%"
                else:
                    yield status

    async def unload_model(self, model_name: str) -> None:
        """Unload a model from VRAM by setting keep_alive to 0."""
        client = await self._get_client()
        payload = {
            "model": model_name,
            "messages": [],
            "keep_alive": 0,
        }
        resp = await client.post("/api/chat", json=payload)
        # Some models may return error on empty messages, that's ok
        # The keep_alive=0 still triggers unload


# Singleton
_ollama: OllamaClient | None = None


def get_ollama() -> OllamaClient:
    global _ollama
    if _ollama is None:
        _ollama = OllamaClient()
    return _ollama
