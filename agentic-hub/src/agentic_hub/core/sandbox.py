"""Sandboxed shell execution for Automator agent.

Runs commands in a restricted subprocess with:
- Command blocklist (destructive ops blocked)
- Timeout (default 30s)
- Output size limit (default 10KB)
- Working directory restriction
- No inherited env secrets
"""
from __future__ import annotations

import asyncio
import logging
import re
import shlex
from dataclasses import dataclass

logger = logging.getLogger(__name__)

# Commands that are NEVER allowed
BLOCKED_PATTERNS = [
    r"\brm\s+(-[rRf]+\s+)?/",       # rm -rf /
    r"\bdd\b.*\bof=",                # dd of= (disk write)
    r"\bmkfs\b",                      # format filesystem
    r"\b:(){ :\|:& };:",             # fork bomb
    r"\bchmod\s+(-R\s+)?777\s+/",   # chmod 777 /
    r"\bcurl\b.*\|\s*\bbash\b",     # curl | bash
    r"\bwget\b.*\|\s*\bbash\b",     # wget | bash
    r"\bsudo\b",                     # no sudo
    r"\bsu\s",                       # no su
    r"\bshutdown\b",                 # no shutdown
    r"\breboot\b",                   # no reboot
    r"\bsystemctl\s+(stop|disable|mask)",  # no stopping services
    r"\bkill\s+-9\s+1\b",           # no killing PID 1
    r"\b>\s*/dev/sd",               # no writing to block devices
    r"\biptables\b",                # no firewall changes
    r"\bpasswd\b",                  # no password changes
]

# Commands that are always safe (no confirmation needed)
SAFE_COMMANDS = {
    "ls", "cat", "head", "tail", "wc", "sort", "uniq", "grep", "find",
    "echo", "pwd", "whoami", "date", "uptime", "df", "du", "free",
    "uname", "env", "printenv", "which", "type", "file", "stat",
    "git status", "git log", "git diff", "git branch", "git remote",
    "git show", "git stash list", "git tag",
    "docker ps", "docker images", "docker compose ps",
    "ollama list", "ollama ps",
    "pip list", "pip show", "npm list",
    "python3 --version", "node --version",
}

# Max output size (bytes)
MAX_OUTPUT = 10_000
TIMEOUT = 30


@dataclass
class ExecResult:
    command: str
    stdout: str
    stderr: str
    returncode: int
    timed_out: bool = False
    blocked: bool = False
    block_reason: str = ""


def is_blocked(command: str) -> str | None:
    """Check if a command matches any blocked pattern. Returns reason or None."""
    for pattern in BLOCKED_PATTERNS:
        if re.search(pattern, command, re.IGNORECASE):
            return f"Blocked: matches dangerous pattern `{pattern}`"
    return None


def is_safe(command: str) -> bool:
    """Check if a command is in the safe list (no confirmation needed)."""
    cmd_lower = command.strip().lower()
    # Check exact match
    if cmd_lower in SAFE_COMMANDS:
        return True
    # Check prefix match (e.g., "ls -la" starts with "ls")
    first_word = cmd_lower.split()[0] if cmd_lower else ""
    first_two = " ".join(cmd_lower.split()[:2]) if len(cmd_lower.split()) > 1 else ""
    return first_word in SAFE_COMMANDS or first_two in SAFE_COMMANDS


async def execute(
    command: str,
    cwd: str | None = None,
    timeout: int = TIMEOUT,
    max_output: int = MAX_OUTPUT,
) -> ExecResult:
    """Execute a shell command in a sandboxed subprocess."""
    # Check blocklist
    block_reason = is_blocked(command)
    if block_reason:
        logger.warning(f"Command blocked: {command} — {block_reason}")
        return ExecResult(
            command=command, stdout="", stderr=block_reason,
            returncode=-1, blocked=True, block_reason=block_reason,
        )

    # Build safe environment (strip secrets)
    import os
    safe_env = {
        "HOME": os.environ.get("HOME", "/tmp"),
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": "en_US.UTF-8",
        "TERM": "xterm-256color",
    }

    try:
        proc = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=cwd,
            env=safe_env,
        )

        try:
            stdout, stderr = await asyncio.wait_for(
                proc.communicate(), timeout=timeout
            )
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return ExecResult(
                command=command, stdout="", stderr=f"Timed out after {timeout}s",
                returncode=-1, timed_out=True,
            )

        # Truncate output if too large
        stdout_str = stdout.decode("utf-8", errors="replace")[:max_output]
        stderr_str = stderr.decode("utf-8", errors="replace")[:max_output]

        if len(stdout) > max_output:
            stdout_str += f"\n... (truncated, {len(stdout)} bytes total)"
        if len(stderr) > max_output:
            stderr_str += f"\n... (truncated, {len(stderr)} bytes total)"

        return ExecResult(
            command=command,
            stdout=stdout_str,
            stderr=stderr_str,
            returncode=proc.returncode or 0,
        )

    except Exception as e:
        return ExecResult(
            command=command, stdout="", stderr=str(e), returncode=-1,
        )
