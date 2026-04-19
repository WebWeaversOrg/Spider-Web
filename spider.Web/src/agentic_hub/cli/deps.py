"""Dependency checks and installers for spider.Web (cross-platform, best-effort).

This is for *external* runtime dependencies that pip cannot provide, such as Ollama.
"""
from __future__ import annotations

import platform
import shutil
import subprocess
import time
import webbrowser

import httpx


def is_ollama_reachable(base_url: str = "http://localhost:11434", timeout_sec: float = 1.5) -> bool:
    try:
        r = httpx.get(f"{base_url.rstrip('/')}/api/tags", timeout=timeout_sec)
        return r.status_code == 200
    except Exception:
        return False


def is_ollama_installed() -> bool:
    exe = shutil.which("ollama")
    if not exe:
        return False
    try:
        r = subprocess.run(
            [exe, "--version"], capture_output=True, text=True, timeout=3, check=False,
        )
        return r.returncode == 0
    except Exception:
        return False


def try_start_ollama() -> bool:
    """Try to start the Ollama daemon (best-effort).

    On Windows, the installed app typically runs a background service.
    On Linux/macOS, `ollama serve` starts the daemon.
    """
    exe = shutil.which("ollama")
    if not exe:
        return False
    try:
        kwargs: dict = {
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        sysname = platform.system().lower()
        if "windows" in sysname:
            # Best-effort detach on Windows
            kwargs["creationflags"] = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        else:
            kwargs["start_new_session"] = True

        subprocess.Popen([exe, "serve"], **kwargs)
        return True
    except Exception:
        return False


def _run(cmd: list[str], timeout_sec: int = 900) -> int:
    # check=False because callers inspect returncode to decide next step.
    r = subprocess.run(cmd, timeout=timeout_sec, check=False)
    return r.returncode


def install_ollama(open_download_on_fail: bool = True) -> bool:
    """Install Ollama (best-effort, platform-specific).

    Returns True if an install was attempted successfully (not necessarily reachable yet).
    """
    sysname = platform.system().lower()

    # Windows: winget preferred
    if "windows" in sysname:
        winget = shutil.which("winget")
        if winget:
            # Note: winget may prompt for agreements; that's OK in an interactive terminal.
            rc = _run([winget, "install", "-e", "--id", "Ollama.Ollama", "--accept-package-agreements", "--accept-source-agreements"])
            return rc == 0
        if open_download_on_fail:
            webbrowser.open("https://ollama.com/download")
        return False

    # macOS: brew if present, else open download page
    if "darwin" in sysname:
        brew = shutil.which("brew")
        if brew:
            rc = _run([brew, "install", "ollama"])
            return rc == 0
        if open_download_on_fail:
            webbrowser.open("https://ollama.com/download")
        return False

    # Linux: official install script (requires curl)
    curl = shutil.which("curl")
    bash = shutil.which("bash")
    sh = shutil.which("sh")
    if curl and (bash or sh):
        # Official quick install pattern. User is already executing hub locally.
        if bash:
            rc = _run([bash, "-lc", "curl -fsSL https://ollama.com/install.sh | sh"])
        else:
            rc = _run([sh, "-c", "curl -fsSL https://ollama.com/install.sh | sh"])
        return rc == 0

    if open_download_on_fail:
        webbrowser.open("https://ollama.com/download")
    return False


def ensure_ollama(
    *,
    base_url: str = "http://localhost:11434",
    auto_install: bool = True,
    open_download_on_fail: bool = True,
    wait_sec: float = 8.0,
) -> tuple[bool, str]:
    """Ensure Ollama is installed and reachable.

    Returns (ok, message).
    """
    if is_ollama_reachable(base_url):
        return True, "Ollama reachable"

    if is_ollama_installed():
        try_start_ollama()
        # Wait briefly for daemon to come up
        until = time.time() + max(1.0, wait_sec)
        while time.time() < until:
            if is_ollama_reachable(base_url):
                return True, "Ollama started"
            time.sleep(0.25)
        return False, "Ollama installed but not reachable"

    if not auto_install:
        if open_download_on_fail:
            webbrowser.open("https://ollama.com/download")
        return False, "Ollama not installed"

    installed = install_ollama(open_download_on_fail=open_download_on_fail)
    if not installed:
        return False, "Ollama install failed"

    # Try to start after install
    try_start_ollama()
    until = time.time() + max(2.0, wait_sec)
    while time.time() < until:
        if is_ollama_reachable(base_url):
            return True, "Ollama installed and reachable"
        time.sleep(0.5)

    return False, "Ollama installed but not reachable yet"
