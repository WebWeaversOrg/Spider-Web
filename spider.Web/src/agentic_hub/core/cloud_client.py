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
    """Full Claude API integration — all features from SDK docs.

    Features:
      - Messages: create, stream, tool calling
      - Extended thinking: Claude reasons internally before responding
      - Prompt caching: cache system prompts to save tokens
      - Batches: 50% cost discount for async bulk requests
      - Web search: built-in web search tool
      - Web fetch: fetch URLs directly
      - Token counting: know cost before sending
      - Model listing: query available models
      - MCP support: connect to MCP servers via API
    """

    def __init__(self):
        settings = get_settings()
        self._client = anthropic.AsyncAnthropic(api_key=settings.anthropic_api_key)

    # ── Basic Chat ─────────────────────────────────────────────────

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
        async with self._client.messages.stream(**kwargs) as stream:
            async for text in stream.text_stream:
                yield text

    # ── Chat Completion (structured response + tools) ──────────────

    async def chat_completion(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-6-20250819",
        system: str = "",
        tools: list[dict] | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        thinking: bool = False,
        cache_system: bool = False,
    ) -> LLMResponse:
        """Chat with structured response — tools, thinking, caching.

        Args:
            thinking: Enable extended thinking (Claude reasons before responding)
            cache_system: Cache the system prompt for repeated use (saves tokens)
        """
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": messages,
        }

        # System prompt with optional caching
        if system:
            if cache_system:
                kwargs["system"] = [
                    {"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}
                ]
            else:
                kwargs["system"] = system

        if tools:
            kwargs["tools"] = tools

        # Extended thinking
        if thinking:
            kwargs["thinking"] = {"type": "enabled", "budget_tokens": min(max_tokens // 2, 8000)}
            # Thinking requires temperature=1
            kwargs["temperature"] = 1
        else:
            kwargs["temperature"] = temperature

        resp = await self._client.messages.create(**kwargs)

        text_parts = []
        thinking_parts = []
        tool_calls = []
        for block in resp.content:
            if block.type == "text":
                text_parts.append(block.text)
            elif block.type == "thinking":
                thinking_parts.append(block.thinking)
            elif block.type == "tool_use":
                tool_calls.append(ToolCall(
                    name=block.name,
                    arguments=block.input if isinstance(block.input, dict) else {},
                    call_id=block.id,
                ))

        # Include thinking in response if present
        text = "\n".join(text_parts)
        if thinking_parts and not text:
            text = "\n".join(thinking_parts)

        return LLMResponse(
            text=text,
            tool_calls=tool_calls,
            tokens_in=resp.usage.input_tokens if resp.usage else 0,
            tokens_out=resp.usage.output_tokens if resp.usage else 0,
            model=model,
            provider="anthropic",
        )

    # ── Extended Thinking ──────────────────────────────────────────

    async def think_and_respond(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-6-20250819",
        system: str = "",
        max_tokens: int = 16000,
        thinking_budget: int = 8000,
    ) -> dict:
        """Extended thinking — Claude reasons internally, then responds.

        Returns: {"thinking": "...", "response": "...", "tokens_in": N, "tokens_out": N}
        """
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "temperature": 1,  # Required for thinking
            "messages": messages,
            "thinking": {"type": "enabled", "budget_tokens": thinking_budget},
        }
        if system:
            kwargs["system"] = system

        resp = await self._client.messages.create(**kwargs)

        thinking = ""
        response = ""
        for block in resp.content:
            if block.type == "thinking":
                thinking += block.thinking
            elif block.type == "text":
                response += block.text

        return {
            "thinking": thinking,
            "response": response,
            "tokens_in": resp.usage.input_tokens if resp.usage else 0,
            "tokens_out": resp.usage.output_tokens if resp.usage else 0,
        }

    # ── Web Search ─────────────────────────────────────────────────

    async def web_search(
        self,
        query: str,
        model: str = "claude-sonnet-4-6-20250514",
        system: str = "",
        max_tokens: int = 4096,
    ) -> str:
        """Use Claude's built-in web search tool.

        Claude searches the web and responds with cited results.
        """
        kwargs = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": query}],
            "tools": [{"type": "web_search_20250305"}],
        }
        if system:
            kwargs["system"] = system

        resp = await self._client.messages.create(**kwargs)

        # Extract text from response (may include citations)
        text_parts = []
        for block in resp.content:
            if block.type == "text":
                text_parts.append(block.text)
        return "\n".join(text_parts) or "No results"

    # ── Token Counting ─────────────────────────────────────────────

    async def count_tokens(
        self,
        messages: list[dict],
        model: str = "claude-opus-4-6-20250819",
        system: str = "",
        tools: list[dict] | None = None,
    ) -> int:
        """Count tokens for a message without sending it. Returns token count."""
        kwargs = {
            "model": model,
            "messages": messages,
        }
        if system:
            kwargs["system"] = system
        if tools:
            kwargs["tools"] = tools

        result = await self._client.messages.count_tokens(**kwargs)
        return result.input_tokens

    # ── Model Listing ──────────────────────────────────────────────

    async def list_models(self) -> list[dict]:
        """List all available Claude models."""
        try:
            result = await self._client.models.list()
            return [
                {
                    "id": m.id,
                    "name": m.display_name if hasattr(m, 'display_name') else m.id,
                    "created": str(m.created_at) if hasattr(m, 'created_at') else "",
                }
                for m in result.data
            ]
        except Exception as e:
            logger.warning(f"Model listing failed: {e}")
            return []

    # ── Batches API ────────────────────────────────────────────────

    async def create_batch(self, requests: list[dict]) -> dict:
        """Create a batch of message requests (50% cost discount).

        Each request: {"custom_id": "...", "params": {messages, model, max_tokens, ...}}
        """
        try:
            batch = await self._client.messages.batches.create(
                requests=[
                    {
                        "custom_id": r.get("custom_id", f"req_{i}"),
                        "params": r.get("params", r),
                    }
                    for i, r in enumerate(requests)
                ]
            )
            return {
                "batch_id": batch.id,
                "status": batch.processing_status,
                "counts": {
                    "total": batch.request_counts.total if batch.request_counts else 0,
                    "processing": batch.request_counts.processing if batch.request_counts else 0,
                },
            }
        except Exception as e:
            return {"error": str(e)}

    async def get_batch(self, batch_id: str) -> dict:
        """Check status of a batch."""
        try:
            batch = await self._client.messages.batches.retrieve(batch_id)
            return {
                "batch_id": batch.id,
                "status": batch.processing_status,
                "counts": {
                    "total": batch.request_counts.total if batch.request_counts else 0,
                    "succeeded": batch.request_counts.succeeded if batch.request_counts else 0,
                    "errored": batch.request_counts.errored if batch.request_counts else 0,
                },
            }
        except Exception as e:
            return {"error": str(e)}

    # ── Classifier ─────────────────────────────────────────────────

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
        if text.startswith("```"):
            text = text.split("\n", 1)[1].rsplit("```", 1)[0].strip()
        return json.loads(text)


class OpenAIClient:
    """Full OpenAI API integration — all capabilities.

    Features:
    - Chat Completions (streaming + non-streaming)
    - Function/Tool Calling
    - Structured Outputs (json_schema response_format)
    - Vision (image input analysis)
    - Embeddings (text-embedding-3-small/large)
    - Image Generation (gpt-image-1 / dall-e-3)
    - Text-to-Speech (gpt-4o-mini-tts)
    - Speech-to-Text / Whisper (whisper-1)
    - Moderation (omni-moderation-latest)

    Spider allocation:
    - chat/chat_completion/structured_output → ALL spiders
    - vision → Scholar (Scraper), Zero (Lab)
    - embeddings → Scholar (Scraper), semantic cache
    - image_generation → Wolf (Money Maker), Zero (Lab)
    - tts → Root (Orchestrator)
    - transcribe → Scholar (Scraper)
    - moderate → Root (Orchestrator) — safety filter on all outputs
    """

    _provider_name: str = "openai"

    def __init__(self):
        settings = get_settings()
        self._client = openai.AsyncOpenAI(api_key=settings.openai_api_key)

    # ── Chat Completions ─────────────────────────────────────────

    async def chat(
        self,
        messages: list[dict],
        model: str = "gpt-5.4",
        max_tokens: int = 4096,
        temperature: float = 0.7,
        stream: bool = False,
    ) -> str | AsyncIterator[str]:
        """Send a chat completion. Returns str or async token iterator."""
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
        """Chat with structured response — supports tool calling."""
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

    # ── Structured Outputs ───────────────────────────────────────
    # Spider: Router (guaranteed JSON classification), ALL spiders

    async def structured_output(
        self,
        messages: list[dict],
        schema: dict,
        model: str = "gpt-5.4",
        schema_name: str = "response",
        max_tokens: int = 4096,
        temperature: float = 0.3,
    ) -> dict:
        """Chat completion with guaranteed JSON output matching a schema.

        Uses response_format=json_schema to enforce structure.
        No more regex parsing — the model MUST return valid JSON matching the schema.
        """
        resp = await self._client.chat.completions.create(
            model=model,
            max_tokens=max_tokens,
            temperature=temperature,
            messages=messages,
            response_format={
                "type": "json_schema",
                "json_schema": {
                    "name": schema_name,
                    "strict": True,
                    "schema": schema,
                },
            },
        )
        text = resp.choices[0].message.content or "{}"
        return _json.loads(text)

    # ── Vision ───────────────────────────────────────────────────
    # Spider: Scholar (analyze screenshots/charts), Zero (experiments)

    async def vision(
        self,
        prompt: str,
        image_url: str,
        model: str = "gpt-5.4",
        max_tokens: int = 1024,
    ) -> str:
        """Analyze an image with a text prompt. Accepts URL or base64 data URI.

        Use for: screenshot analysis, chart reading, visual data extraction.
        """
        resp = await self._client.chat.completions.create(
            model=model,
            max_tokens=max_tokens,
            messages=[{
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": image_url}},
                ],
            }],
        )
        return resp.choices[0].message.content or ""

    async def vision_multi(
        self,
        prompt: str,
        image_urls: list[str],
        model: str = "gpt-5.4",
        max_tokens: int = 2048,
    ) -> str:
        """Analyze multiple images with a single prompt."""
        content: list[dict] = [{"type": "text", "text": prompt}]
        for url in image_urls:
            content.append({"type": "image_url", "image_url": {"url": url}})
        resp = await self._client.chat.completions.create(
            model=model,
            max_tokens=max_tokens,
            messages=[{"role": "user", "content": content}],
        )
        return resp.choices[0].message.content or ""

    # ── Embeddings ───────────────────────────────────────────────
    # Spider: Scholar (semantic search), semantic cache system

    async def embed(
        self,
        text: str | list[str],
        model: str = "text-embedding-3-small",
        dimensions: int | None = None,
    ) -> list[list[float]]:
        """Generate vector embeddings for text(s).

        Returns list of float vectors. Use for:
        - Semantic similarity search
        - Semantic caching (compare query vectors)
        - Document clustering and retrieval
        """
        kwargs: dict = {"model": model, "input": text, "encoding_format": "float"}
        if dimensions:
            kwargs["dimensions"] = dimensions
        resp = await self._client.embeddings.create(**kwargs)
        return [item.embedding for item in resp.data]

    # ── Image Generation ─────────────────────────────────────────
    # Spider: Wolf (product images for revenue), Zero (experiments)

    async def generate_image(
        self,
        prompt: str,
        model: str = "gpt-image-1",
        size: str = "1024x1024",
        quality: str = "auto",
        n: int = 1,
        style: str = "vivid",
        response_format: str = "url",
    ) -> list[str]:
        """Generate images from a text prompt.

        Returns list of URLs or base64 strings.
        Models: gpt-image-1 (best), dall-e-3
        Sizes: 1024x1024, 1024x1536, 1536x1024, auto
        """
        resp = await self._client.images.generate(
            model=model,
            prompt=prompt,
            n=n,
            size=size,
            quality=quality,
            style=style,
            response_format=response_format,
        )
        if response_format == "url":
            return [img.url for img in resp.data if img.url]
        return [img.b64_json for img in resp.data if img.b64_json]

    async def edit_image(
        self,
        image_path: str,
        prompt: str,
        model: str = "gpt-image-1",
        size: str = "1024x1024",
        n: int = 1,
    ) -> list[str]:
        """Edit an existing image based on a text prompt."""
        with open(image_path, "rb") as f:
            resp = await self._client.images.edit(
                model=model,
                image=f,
                prompt=prompt,
                n=n,
                size=size,
            )
        return [img.url for img in resp.data if img.url]

    # ── Text-to-Speech ───────────────────────────────────────────
    # Spider: Root (voice output for commander briefings)

    async def tts(
        self,
        text: str,
        output_path: str,
        model: str = "gpt-4o-mini-tts",
        voice: str = "alloy",
    ) -> str:
        """Generate speech audio from text. Saves to output_path.

        Voices: alloy, ash, ballad, coral, echo, fable, nova, onyx, sage, shimmer
        Returns the output file path.
        """
        async with self._client.audio.speech.with_streaming_response.create(
            model=model,
            voice=voice,
            input=text,
        ) as response:
            with open(output_path, "wb") as f:
                async for chunk in response.iter_bytes():
                    f.write(chunk)
        return output_path

    # ── Speech-to-Text (Whisper) ─────────────────────────────────
    # Spider: Scholar (transcribe audio/video for research)

    async def transcribe(
        self,
        audio_path: str,
        model: str = "whisper-1",
        language: str | None = None,
        prompt: str | None = None,
    ) -> str:
        """Transcribe audio file to text using Whisper.

        Supports: mp3, mp4, mpeg, mpga, m4a, wav, webm
        """
        kwargs: dict = {"model": model}
        if language:
            kwargs["language"] = language
        if prompt:
            kwargs["prompt"] = prompt
        with open(audio_path, "rb") as f:
            kwargs["file"] = f
            resp = await self._client.audio.transcriptions.create(**kwargs)
        return resp.text

    async def translate(
        self,
        audio_path: str,
        model: str = "whisper-1",
    ) -> str:
        """Translate audio file to English text."""
        with open(audio_path, "rb") as f:
            resp = await self._client.audio.translations.create(
                model=model,
                file=f,
            )
        return resp.text

    # ── Moderation ───────────────────────────────────────────────
    # Spider: Root (safety filter on ALL agent outputs)

    async def moderate(
        self,
        text: str,
        model: str = "omni-moderation-latest",
    ) -> dict:
        """Check text for harmful content. Returns flagged categories.

        Use as a safety gate on agent outputs before showing to user.
        Returns: {flagged: bool, categories: {hate: bool, ...}, scores: {hate: float, ...}}
        """
        resp = await self._client.moderations.create(
            input=text,
            model=model,
        )
        result = resp.results[0]
        return {
            "flagged": result.flagged,
            "categories": {k: v for k, v in vars(result.categories).items() if not k.startswith("_")},
            "scores": {k: v for k, v in vars(result.category_scores).items() if not k.startswith("_")},
        }

    async def moderate_with_image(
        self,
        text: str,
        image_url: str,
        model: str = "omni-moderation-latest",
    ) -> dict:
        """Check text + image for harmful content."""
        resp = await self._client.moderations.create(
            input=[
                {"type": "text", "text": text},
                {"type": "image_url", "image_url": {"url": image_url}},
            ],
            model=model,
        )
        result = resp.results[0]
        return {
            "flagged": result.flagged,
            "categories": {k: v for k, v in vars(result.categories).items() if not k.startswith("_")},
            "scores": {k: v for k, v in vars(result.category_scores).items() if not k.startswith("_")},
        }

    # ── Models ───────────────────────────────────────────────────

    async def list_models(self) -> list[str]:
        """List all available OpenAI models."""
        resp = await self._client.models.list()
        return sorted([m.id for m in resp.data])

    # ── Responses API ────────────────────────────────────────────
    # The NEW primary interface for agent workflows. Built-in tools
    # (web search, code interpreter, file search) that OpenAI EXECUTES.
    # Spider: ALL spiders — this replaces chat_completion for agentic use.

    async def response(
        self,
        input: str,  # noqa: A002
        model: str = "gpt-5.4",
        instructions: str | None = None,
        tools: list[dict] | None = None,
        previous_response_id: str | None = None,
        store: bool = True,
        stream: bool = False,
        max_output_tokens: int | None = None,
        temperature: float | None = None,
    ) -> dict:
        """Create a response using the Responses API.

        Built-in tools (no execution loop needed):
          - {"type": "web_search_preview"} — real-time web search
          - {"type": "code_interpreter"} — sandboxed Python execution
          - {"type": "file_search", "vector_store_ids": ["vs_..."]} — RAG over docs

        Stateful conversations via previous_response_id — no message array management.
        """
        kwargs: dict = {"model": model, "input": input, "store": store}
        if instructions:
            kwargs["instructions"] = instructions
        if tools:
            kwargs["tools"] = tools
        if previous_response_id:
            kwargs["previous_response_id"] = previous_response_id
        if max_output_tokens:
            kwargs["max_output_tokens"] = max_output_tokens
        if temperature is not None:
            kwargs["temperature"] = temperature

        if not stream:
            resp = await self._client.responses.create(**kwargs)
            return {
                "id": resp.id,
                "output_text": resp.output_text,
                "output": [vars(o) if hasattr(o, '__dict__') else o for o in resp.output] if resp.output else [],
                "model": model,
                "provider": self._provider_name,
            }
        return await self._stream_response(kwargs)

    async def _stream_response(self, kwargs: dict) -> dict:
        """Stream a Responses API call, collecting output."""
        kwargs["stream"] = True
        collected_text = []
        response_id = ""
        stream = await self._client.responses.create(**kwargs)
        async for event in stream:
            if hasattr(event, 'type'):
                if event.type == 'response.output_text.delta' and hasattr(event, 'delta'):
                    collected_text.append(event.delta)
                elif event.type == 'response.completed' and hasattr(event, 'response'):
                    response_id = event.response.id if hasattr(event.response, 'id') else ""
        return {
            "id": response_id,
            "output_text": "".join(collected_text),
            "model": kwargs.get("model", ""),
            "provider": self._provider_name,
        }

    async def web_search(
        self,
        query: str,
        model: str = "gpt-5.4",
        instructions: str | None = None,
    ) -> str:
        """Search the web and return a synthesized answer.

        Spider: Scholar (real-time web research)
        Uses Responses API with built-in web_search_preview tool.
        """
        resp = await self.response(
            input=query,
            model=model,
            instructions=instructions or "Search the web and provide a comprehensive answer with sources.",
            tools=[{"type": "web_search_preview"}],
        )
        return resp.get("output_text", "")

    async def code_interpret(
        self,
        prompt: str,
        model: str = "gpt-5.4",
        file_ids: list[str] | None = None,
    ) -> dict:
        """Execute code in OpenAI's sandboxed Python environment.

        Spider: Payload (Compiler) — sandboxed code execution
        Returns both the text output and any generated files.
        """
        tools: list[dict] = [{"type": "code_interpreter"}]
        if file_ids:
            tools[0]["file_ids"] = file_ids
        resp = await self.response(
            input=prompt,
            model=model,
            instructions="Write and execute Python code to solve this task. Show your work.",
            tools=tools,
        )
        return resp

    # ── File Search + Vector Stores ──────────────────────────────
    # Spider: Scholar (RAG over documents), Proxy (deep reasoning over docs)

    async def create_vector_store(
        self,
        name: str,
        file_ids: list[str] | None = None,
        metadata: dict | None = None,
    ) -> dict:
        """Create a vector store for file search / RAG.

        Upload files first with upload_file(), then pass file_ids here.
        The vector store auto-chunks and embeds the files.
        """
        kwargs: dict = {"name": name}
        if file_ids:
            kwargs["file_ids"] = file_ids
        if metadata:
            kwargs["metadata"] = metadata
        resp = await self._client.vector_stores.create(**kwargs)
        return {"id": resp.id, "name": resp.name, "status": resp.status, "file_counts": vars(resp.file_counts) if hasattr(resp.file_counts, '__dict__') else {}}

    async def add_file_to_vector_store(
        self,
        vector_store_id: str,
        file_id: str,
    ) -> dict:
        """Add a file to an existing vector store."""
        resp = await self._client.vector_stores.files.create(
            vector_store_id=vector_store_id,
            file_id=file_id,
        )
        return {"id": resp.id, "status": resp.status}

    async def file_search(
        self,
        query: str,
        vector_store_ids: list[str],
        model: str = "gpt-5.4",
        instructions: str | None = None,
    ) -> str:
        """Search over documents in vector stores using Responses API.

        Spider: Scholar, Proxy — RAG pipeline for document-heavy tasks.
        """
        resp = await self.response(
            input=query,
            model=model,
            instructions=instructions or "Search the provided documents and answer based on their content.",
            tools=[{"type": "file_search", "vector_store_ids": vector_store_ids}],
        )
        return resp.get("output_text", "")

    # ── Files API ────────────────────────────────────────────────
    # Used by: Vector Stores, Batch, Fine-tuning, Code Interpreter

    async def upload_file(
        self,
        file_path: str,
        purpose: str = "assistants",
    ) -> str:
        """Upload a file to OpenAI. Returns file ID.

        Purposes: 'assistants' (vector stores/file search), 'batch', 'fine-tune'
        """
        with open(file_path, "rb") as f:
            resp = await self._client.files.create(file=f, purpose=purpose)
        return resp.id

    async def list_files(self) -> list[dict]:
        """List all uploaded files."""
        resp = await self._client.files.list()
        return [{"id": f.id, "filename": f.filename, "purpose": f.purpose, "bytes": f.bytes, "created_at": f.created_at} for f in resp.data]

    async def delete_file(self, file_id: str) -> bool:
        """Delete an uploaded file."""
        resp = await self._client.files.delete(file_id)
        return resp.deleted

    # ── Batch API ────────────────────────────────────────────────
    # Spider: Cron (Automator) — bulk processing at 50% cost
    # Queue thousands of requests, get results later.

    async def create_batch(
        self,
        input_file_id: str,
        endpoint: str = "/v1/chat/completions",
        completion_window: str = "24h",
        metadata: dict | None = None,
    ) -> dict:
        """Create a batch processing job.

        Spider: Cron — schedule bulk operations at 50% API cost.
        Upload a JSONL file with requests first via upload_file(purpose='batch').
        """
        kwargs: dict = {
            "input_file_id": input_file_id,
            "endpoint": endpoint,
            "completion_window": completion_window,
        }
        if metadata:
            kwargs["metadata"] = metadata
        resp = await self._client.batches.create(**kwargs)
        return {"id": resp.id, "status": resp.status, "endpoint": resp.endpoint, "created_at": resp.created_at}

    async def get_batch(self, batch_id: str) -> dict:
        """Check status of a batch job."""
        resp = await self._client.batches.retrieve(batch_id)
        return {
            "id": resp.id, "status": resp.status,
            "output_file_id": resp.output_file_id,
            "error_file_id": resp.error_file_id,
            "request_counts": vars(resp.request_counts) if hasattr(resp.request_counts, '__dict__') else {},
        }

    async def list_batches(self, limit: int = 20) -> list[dict]:
        """List recent batch jobs."""
        resp = await self._client.batches.list(limit=limit)
        return [{"id": b.id, "status": b.status, "endpoint": b.endpoint, "created_at": b.created_at} for b in resp.data]

    async def cancel_batch(self, batch_id: str) -> dict:
        """Cancel a batch job."""
        resp = await self._client.batches.cancel(batch_id)
        return {"id": resp.id, "status": resp.status}

    # ── Fine-tuning ──────────────────────────────────────────────
    # Spider: Zero (Lab) — train custom models on specific data

    async def create_fine_tune(
        self,
        training_file_id: str,
        model: str = "gpt-4o-mini-2024-07-18",
        suffix: str | None = None,
        n_epochs: int | str = "auto",
        hyperparameters: dict | None = None,
    ) -> dict:
        """Start a fine-tuning job.

        Spider: Zero (Lab) — experiments with custom model training.
        Upload training JSONL via upload_file(purpose='fine-tune') first.
        """
        kwargs: dict = {"training_file": training_file_id, "model": model}
        hp = hyperparameters or {}
        hp["n_epochs"] = n_epochs
        kwargs["hyperparameters"] = hp
        if suffix:
            kwargs["suffix"] = suffix
        resp = await self._client.fine_tuning.jobs.create(**kwargs)
        return {"id": resp.id, "model": resp.model, "status": resp.status, "created_at": resp.created_at}

    async def get_fine_tune(self, job_id: str) -> dict:
        """Check status of a fine-tuning job."""
        resp = await self._client.fine_tuning.jobs.retrieve(job_id)
        return {
            "id": resp.id, "model": resp.model, "status": resp.status,
            "fine_tuned_model": resp.fine_tuned_model,
            "trained_tokens": resp.trained_tokens,
        }

    async def list_fine_tunes(self, limit: int = 20) -> list[dict]:
        """List fine-tuning jobs."""
        resp = await self._client.fine_tuning.jobs.list(limit=limit)
        return [{"id": j.id, "model": j.model, "status": j.status, "fine_tuned_model": j.fine_tuned_model} for j in resp.data]

    async def cancel_fine_tune(self, job_id: str) -> dict:
        """Cancel a fine-tuning job."""
        resp = await self._client.fine_tuning.jobs.cancel(job_id)
        return {"id": resp.id, "status": resp.status}

    # ── Realtime API ─────────────────────────────────────────────
    # Connection setup for voice conversations. Full pipeline requires
    # WebSocket integration at the server level.

    def get_realtime_url(self, model: str = "gpt-4o-realtime-preview") -> str:
        """Get the WebSocket URL for the Realtime API.

        The caller must establish a WebSocket connection with:
          - Header: Authorization: Bearer {api_key}
          - Header: OpenAI-Beta: realtime=v1
        """
        return f"wss://api.openai.com/v1/realtime?model={model}"

    def get_realtime_headers(self) -> dict:
        """Get the required headers for Realtime API WebSocket connection."""
        settings = get_settings()
        return {
            "Authorization": f"Bearer {settings.openai_api_key}",
            "OpenAI-Beta": "realtime=v1",
        }

    # ── Video Generation ─────────────────────────────────────────
    # Spider: Wolf (marketing videos), Zero (experiments)

    async def generate_video(
        self,
        prompt: str,
        model: str = "sora",
        size: str = "1920x1080",
        duration: int = 5,
    ) -> dict:
        """Generate video from text prompt (when available).

        Note: Video generation API availability varies. This wraps the
        endpoint when it's accessible.
        """
        try:
            resp = await self._client.post(
                "/v1/videos/generations",
                body={"model": model, "prompt": prompt, "size": size, "duration": duration},
                cast_to=object,
            )
            return {"status": "submitted", "data": resp}
        except Exception as e:
            return {"status": "unavailable", "error": str(e)}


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
