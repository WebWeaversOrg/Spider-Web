"""Auth token utilities for spider.Web.

The hub uses a single bearer token to protect all `/api/*` routes and the chat
WebSocket. The token is:
  - printed to the server terminal on startup (never logged)
  - persisted to `~/.spider-web-token` (preferred) and also the OS temp dir

Persisting the token avoids "token changes every restart" issues on Windows and
stops browser sessions from bouncing between 200 and 401 after server restarts.

Token writes go through `atomic_write` — a non-atomic crash mid-write would
leave the token file empty and self-DoS the whole API until manually cleared.
"""
from __future__ import annotations

import os
import secrets
import tempfile
from pathlib import Path

from agentic_hub.core.fs_safety import atomic_write


def token_paths() -> list[Path]:
    # Prefer a stable home-dir location; also mirror into temp for convenience.
    return [
        Path.home() / ".spider-web-token",
        Path(tempfile.gettempdir()) / ".spider-web-token",
    ]


def _read_existing_token() -> str:
    for p in token_paths():
        try:
            if p.exists():
                t = p.read_text().strip()
                if t:
                    return t
        except Exception:
            continue
    return ""


def _write_token(token: str) -> None:
    for p in token_paths():
        try:
            atomic_write(p, token, mode=(None if os.name == "nt" else 0o600))
        except Exception:
            continue


def load_or_create_auth_token() -> str:
    """Load a persisted token, or create one if none exists.

    Set `SPIDER_WEB_ROTATE_TOKEN=1` to force rotation on next start.
    """
    rotate = (os.environ.get("SPIDER_WEB_ROTATE_TOKEN", "").strip() in {"1", "true", "True", "yes", "YES"})
    if not rotate:
        existing = _read_existing_token()
        if existing:
            return existing

    token = secrets.token_urlsafe(32)
    _write_token(token)
    return token


AUTH_TOKEN = load_or_create_auth_token()

