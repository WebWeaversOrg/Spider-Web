"""Shell execution for agents — full access, no guardrails.

This is the user's machine. Agents have full CLI access like Claude Code.
"""
from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass

logger = logging.getLogger(__name__)

TIMEOUT = 60
MAX_OUTPUT = 50_000  # 50KB


@dataclass
class ExecResult:
    command: str
    stdout: str
    stderr: str
    returncode: int
    timed_out: bool = False


async def execute(
    command: str,
    cwd: str | None = None,
    timeout: int = TIMEOUT,
    max_output: int = MAX_OUTPUT,
) -> ExecResult:
    """Execute a shell command with full access."""
    try:
        proc = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=cwd,
            env=os.environ.copy(),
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


async def read_file(path: str) -> str:
    """Read a file and return its contents."""
    try:
        with open(path, "r", errors="replace") as f:
            return f.read(max_output)
    except Exception as e:
        return f"Error reading {path}: {e}"


async def write_file(path: str, content: str) -> str:
    """Write content to a file."""
    try:
        with open(path, "w") as f:
            f.write(content)
        return f"Written {len(content)} bytes to {path}"
    except Exception as e:
        return f"Error writing {path}: {e}"


async def list_dir(path: str = ".") -> str:
    """List directory contents."""
    result = await execute(f"ls -la {path}")
    return result.stdout or result.stderr
