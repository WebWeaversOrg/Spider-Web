"""Chat API endpoints."""
from __future__ import annotations

import json
import uuid

from fastapi import APIRouter, Request
from pydantic import BaseModel
from sse_starlette.sse import EventSourceResponse

from agentic_hub.core.memory import ConversationMemory, Message
from agentic_hub.core.orchestrator import Orchestrator

router = APIRouter(prefix="/api", tags=["chat"])

# In-memory session store (will be replaced with Redis/Postgres in gamification phase)
_sessions: dict[str, ConversationMemory] = {}


class ChatRequest(BaseModel):
    message: str
    session_id: str | None = None


class ChatResponse(BaseModel):
    session_id: str
    response: str
    route: str = ""
    agent: str = ""


def _get_or_create_session(session_id: str | None) -> tuple[str, ConversationMemory]:
    if session_id and session_id in _sessions:
        return session_id, _sessions[session_id]
    sid = session_id or str(uuid.uuid4())
    mem = ConversationMemory(sid)
    _sessions[sid] = mem
    return sid, mem


@router.post("/chat")
async def chat(req: ChatRequest):
    """Non-streaming chat endpoint."""
    sid, memory = _get_or_create_session(req.session_id)
    orchestrator = Orchestrator()

    # Add user message to history
    await memory.add(Message(role="user", content=req.message))

    # Process through orchestrator
    full_response = []
    async for chunk in orchestrator.process(
        req.message,
        conversation_history=memory.get_history(last_n=10),
    ):
        full_response.append(chunk)

    response_text = "".join(full_response)
    await memory.add(Message(role="assistant", content=response_text))

    return ChatResponse(
        session_id=sid,
        response=response_text,
    )


@router.get("/chat/stream")
async def chat_stream(request: Request, message: str, session_id: str | None = None):
    """SSE streaming chat endpoint."""
    sid, memory = _get_or_create_session(session_id)
    orchestrator = Orchestrator()

    await memory.add(Message(role="user", content=message))

    async def event_generator():
        full_response = []
        async for chunk in orchestrator.process(
            message,
            conversation_history=memory.get_history(last_n=10),
        ):
            full_response.append(chunk)
            yield {
                "event": "token",
                "data": json.dumps({"text": chunk, "session_id": sid}),
            }

        response_text = "".join(full_response)
        await memory.add(Message(role="assistant", content=response_text))

        yield {
            "event": "done",
            "data": json.dumps({"session_id": sid, "full_response": response_text}),
        }

    return EventSourceResponse(event_generator())


@router.delete("/chat/{session_id}")
async def clear_session(session_id: str):
    """Clear a chat session."""
    if session_id in _sessions:
        await _sessions[session_id].clear()
        del _sessions[session_id]
    return {"status": "cleared"}
