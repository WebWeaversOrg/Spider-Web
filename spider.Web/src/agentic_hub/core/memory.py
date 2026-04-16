"""Conversation memory backed by Redis + in-memory fallback."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).parent.parent.parent.parent / "data"
CONV_DIR = DATA_DIR / "conversations"
INDEX_FILE = CONV_DIR / "index.json"

_SAFE_ID = re.compile(r"^[a-zA-Z0-9_\-]{1,128}$")

_index_lock = asyncio.Lock()
_file_locks: dict[str, asyncio.Lock] = {}


def _sanitize_id(conversation_id: str) -> str:
    """Validate and return a safe conversation ID, or raise ValueError."""
    if not _SAFE_ID.match(conversation_id):
        raise ValueError(f"Invalid conversation ID: {conversation_id!r}")
    return conversation_id


def _get_lock(conversation_id: str) -> asyncio.Lock:
    if conversation_id not in _file_locks:
        _file_locks[conversation_id] = asyncio.Lock()
    return _file_locks[conversation_id]


def _now_iso() -> str:
    return datetime.now().isoformat()


def _ensure_dirs() -> None:
    CONV_DIR.mkdir(parents=True, exist_ok=True)


def _atomic_write(path: Path, content: str) -> None:
    """Write content to path atomically via temp file + rename."""
    _ensure_dirs()
    fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_index() -> dict[str, Any]:
    _ensure_dirs()
    if not INDEX_FILE.exists():
        return {"version": 1, "updated_at": _now_iso(), "conversations": {}}
    try:
        data = json.loads(INDEX_FILE.read_text())
        if not isinstance(data, dict):
            raise ValueError("index is not dict")
        data.setdefault("version", 1)
        data.setdefault("conversations", {})
        if not isinstance(data["conversations"], dict):
            data["conversations"] = {}
        return data
    except Exception:
        return {"version": 1, "updated_at": _now_iso(), "conversations": {}}


def _write_index(index: dict[str, Any]) -> None:
    index["updated_at"] = _now_iso()
    _atomic_write(INDEX_FILE, json.dumps(index, indent=2, default=str))


def _safe_preview(text: str, limit: int = 140) -> str:
    t = (text or "").replace("\x00", "").strip().replace("\n", " ")
    return t[:limit]


def _read_last_jsonl(path: Path, last_n: int, max_bytes: int = 1_000_000) -> list[dict[str, Any]]:
    """Read last N JSONL lines without loading entire file (best-effort)."""
    if not path.exists() or last_n <= 0:
        return []
    try:
        size = path.stat().st_size
        read_size = min(size, max_bytes)
        with open(path, "rb") as f:
            f.seek(size - read_size)
            chunk = f.read(read_size)
        text = chunk.decode("utf-8", errors="ignore")
        lines = [ln for ln in text.splitlines() if ln.strip()]
        out: list[dict[str, Any]] = []
        for ln in lines[-last_n:]:
            try:
                obj = json.loads(ln)
                if isinstance(obj, dict):
                    out.append(obj)
            except Exception:
                continue
        return out
    except Exception:
        return []


@dataclass
class Message:
    role: str       # "user", "assistant", "system"
    content: str
    agent: str = ""
    model: str = ""
    source: str = ""  # "local" or "cloud"
    timestamp: str = ""

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Message":
        return cls(
            role=str(d.get("role", "")),
            content=str(d.get("content", "")),
            agent=str(d.get("agent", "")),
            model=str(d.get("model", "")),
            source=str(d.get("source", "")),
            timestamp=str(d.get("timestamp", "")),
        )


class ConversationMemory:
    """Manages conversation history for a session.

    Stores messages in-memory with optional Redis persistence.
    Redis is best-effort — works without it.
    """

    def __init__(self, conversation_id: str, max_messages: int = 50):
        self.conversation_id = _sanitize_id(conversation_id)
        self.max_messages = max_messages
        self._messages: list[Message] = []
        self._redis = None
        self._disk_path = CONV_DIR / f"{self.conversation_id}.jsonl"

        # Best-effort load of recent context for continuity across restarts.
        self._load_recent_from_disk()

    def _load_recent_from_disk(self) -> None:
        objs = _read_last_jsonl(self._disk_path, last_n=self.max_messages)
        if not objs:
            return
        self._messages = [Message.from_dict(o) for o in objs][-self.max_messages:]

    async def connect_redis(self, redis_url: str) -> None:
        """Optionally connect to Redis for persistence."""
        try:
            import redis.asyncio as aioredis
            self._redis = aioredis.from_url(redis_url, decode_responses=True)
            await self._redis.ping()
            # Load existing messages
            stored = await self._redis.lrange(f"conv:{self.conversation_id}", 0, -1)
            self._messages = [Message(**json.loads(m)) for m in stored]
            logger.info(f"Redis connected, loaded {len(self._messages)} messages")
        except Exception as e:
            logger.warning(f"Redis unavailable, using in-memory only: {e}")
            self._redis = None

    async def add(self, message: Message) -> None:
        """Add a message to the conversation."""
        if not message.timestamp:
            message.timestamp = _now_iso()
        self._messages.append(message)
        if len(self._messages) > self.max_messages:
            self._messages = self._messages[-self.max_messages:]

        # Persist to disk (always, best-effort).
        await self._append_to_disk(message)

        if self._redis:
            try:
                await self._redis.rpush(
                    f"conv:{self.conversation_id}",
                    json.dumps(message.__dict__),
                )
                await self._redis.ltrim(
                    f"conv:{self.conversation_id}",
                    -self.max_messages, -1,
                )
                await self._redis.expire(f"conv:{self.conversation_id}", 3600)
            except Exception as e:
                logger.warning(f"Redis write failed: {e}")

    async def _append_to_disk(self, message: Message) -> None:
        _ensure_dirs()
        lock = _get_lock(self.conversation_id)
        async with lock:
            try:
                with open(self._disk_path, "a", encoding="utf-8") as f:
                    f.write(json.dumps(message.__dict__, default=str) + "\n")
            except Exception as e:
                logger.debug(f"Disk append failed (non-fatal): {e}")

            # Update index metadata
            try:
                async with _index_lock:
                    index = _read_index()
                    convs = index.get("conversations", {})
                    meta = convs.get(self.conversation_id, {})
                    created_at = meta.get("created_at") or message.timestamp or _now_iso()
                    title = meta.get("title") or _safe_preview(message.content, 60) or "New conversation"
                    msg_count = int(meta.get("message_count") or 0) + 1
                    convs[self.conversation_id] = {
                        "session_id": self.conversation_id,
                        "title": title,
                        "created_at": created_at,
                        "updated_at": message.timestamp or _now_iso(),
                        "message_count": msg_count,
                        "last_preview": _safe_preview(message.content),
                    }
                    index["conversations"] = convs
                    _write_index(index)
            except Exception:
                pass

    def get_history(self, last_n: int | None = None) -> list[dict]:
        """Get conversation history as list of dicts for API calls."""
        msgs = self._messages if last_n is None else self._messages[-last_n:]
        return [{"role": m.role, "content": m.content} for m in msgs]

    def get_full_history(self) -> list[Message]:
        """Get full message objects with metadata."""
        return list(self._messages)

    def load_all_messages(self, limit: int = 0) -> list[Message]:
        """Load full conversation from disk. limit=0 means all."""
        if not self._disk_path.exists():
            return []
        try:
            lines = [ln for ln in self._disk_path.read_text(encoding="utf-8", errors="ignore").splitlines() if ln.strip()]
            if limit and limit > 0:
                lines = lines[-limit:]
            out: list[Message] = []
            for ln in lines:
                try:
                    obj = json.loads(ln)
                    if isinstance(obj, dict):
                        out.append(Message.from_dict(obj))
                except Exception:
                    continue
            return out
        except Exception:
            return []

    async def clear(self) -> None:
        """Clear conversation history."""
        self._messages.clear()
        if self._redis:
            try:
                await self._redis.delete(f"conv:{self.conversation_id}")
            except Exception:
                pass

        # Remove persisted conversation + index entry (best-effort).
        lock = _get_lock(self.conversation_id)
        async with lock:
            try:
                if self._disk_path.exists():
                    self._disk_path.unlink()
            except Exception:
                pass
        try:
            async with _index_lock:
                index = _read_index()
                convs = index.get("conversations", {})
                convs.pop(self.conversation_id, None)
                index["conversations"] = convs
                _write_index(index)
        except Exception:
            pass


def list_conversations(limit: int = 50) -> list[dict[str, Any]]:
    """List persisted conversations (from index)."""
    index = _read_index()
    convs = list(index.get("conversations", {}).values())
    convs.sort(key=lambda c: str(c.get("updated_at", "")), reverse=True)
    return convs[: max(1, min(limit, 200))]


def get_conversation_meta(session_id: str) -> dict[str, Any]:
    session_id = _sanitize_id(session_id)
    index = _read_index()
    return dict(index.get("conversations", {}).get(session_id, {}) or {})


def load_conversation_messages(session_id: str, limit: int = 0) -> list[dict[str, Any]]:
    """Load messages for a persisted conversation from disk."""
    session_id = _sanitize_id(session_id)
    mem = ConversationMemory(session_id)
    msgs = mem.load_all_messages(limit=limit)
    return [m.__dict__ for m in msgs]


async def set_conversation_title(session_id: str, title: str) -> dict[str, Any]:
    session_id = _sanitize_id(session_id)
    t = (title or "").strip()[:120]
    if not t:
        t = "New conversation"
    async with _index_lock:
        index = _read_index()
        convs = index.get("conversations", {})
        meta = convs.get(session_id, {"session_id": session_id, "created_at": _now_iso()})
        meta["title"] = t
        meta["updated_at"] = meta.get("updated_at") or _now_iso()
        convs[session_id] = meta
        index["conversations"] = convs
        _write_index(index)
        return meta
