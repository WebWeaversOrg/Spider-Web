"""Terminal UI — ASCII art spider.Web with persistent header.

The web and spiders stay at the top of the terminal.
Chat scrolls below. Spiders update in real-time as agents work.
"""
from __future__ import annotations

import asyncio
import sys
import os
import shutil

import httpx
from rich.console import Console
from rich.live import Live
from rich.panel import Panel
from rich.text import Text
from rich.layout import Layout
from rich.table import Table

console = Console()
HUB_BASE = "http://localhost:8420"

# Spider ASCII art per agent
SPIDER_ART = {
    "idle": r'''
  /\  .-"""-.  /\
 //\\/  ,,,  \//\\
 |/\| ,;;;;;, |/\|
 //\\\;-"""-;///\\
//  \/   .   \/  \\''',
    "working": r'''
  /\  .-"""-.  /\
 //\\/  >>>  \//\\
 |/\| ,;***;, |/\|
 //\\\;-!!!-;///\\
//  \/   *   \/  \\''',
}

WEB_HEADER = r"""[red]
         .              .              .
    .         .    [bold] 🕸  SPIDER WEB [/bold]   .         .
         .        [dim]蜘蛛の巣[/dim]         .
    \       |      /          \      |       /
     \      |     /            \     |      /
      \     |    /              \    |     /
  ─────[cyan]SCHOLAR[/cyan]────[yellow]OPS CENTER[/yellow]────[purple]ORACLE[/purple]─────
      /     |    \              /    |     \
     /      |     \            /     |      \
    /       |      \          /      |       \
         [amber]AUTOMATOR[/amber]          [red]CODE TEAM[/red]
         .              .              .
    ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─[/red]"""

MINI_SPIDER = {
    "scholar": "[cyan]🕷 Scholar[/cyan]",
    "oracle": "[purple]🕷 Oracle[/purple]",
    "automator": "[yellow]🕷 Auto[/yellow]",
    "code_team": "[red]🕷 Code[/red]",
    "cockpit": "[bold red]🕷 Opus[/bold red]",
}


def build_status_bar(stats: dict | None) -> str:
    """Build a one-line status bar."""
    if not stats:
        return "[dim]Loading...[/dim]"
    xp = stats.get("total_xp", 0)
    lvl = stats.get("level", 0)
    streak = stats.get("streak", {}).get("current", 0)
    return f"[bold red]Lv {lvl}[/bold red] · [white]{xp:,} XP[/white] · [yellow]🔥{streak}[/yellow]"


async def tui_chat():
    """Full terminal UI with persistent ASCII web header."""
    console.clear()

    # Check server
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{HUB_BASE}/health")
            if r.status_code != 200:
                raise Exception()
    except Exception:
        console.print("[red]Server not running. Start with: spiders[/red]")
        return

    # Get initial stats
    stats = None
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{HUB_BASE}/api/game/stats")
            stats = r.json()
    except Exception:
        pass

    # Print persistent header
    console.print(WEB_HEADER)
    console.print(f"  {build_status_bar(stats)}")
    console.print("[dim]  Type a message. /quit to exit. /new for fresh conversation.[/dim]\n")

    session_id = None

    while True:
        try:
            user_input = console.input("[bold red]you >[/bold red] ").strip()
        except (EOFError, KeyboardInterrupt):
            console.print("\n[dim]🕸 Goodbye.[/dim]")
            break

        if not user_input:
            continue
        if user_input.lower() in ("/quit", "/exit", "/q"):
            console.print("[dim]🕸 Goodbye.[/dim]")
            break
        if user_input.lower() == "/new":
            if session_id:
                async with httpx.AsyncClient() as c:
                    await c.delete(f"{HUB_BASE}/api/chat/{session_id}")
            session_id = None
            console.print("[dim]New conversation.[/dim]\n")
            continue

        # Stream response
        params = {"message": user_input}
        if session_id:
            params["session_id"] = session_id

        agent = ""
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10, read=300, write=10, pool=10)) as client:
                async with client.stream("GET", f"{HUB_BASE}/api/chat/stream", params=params) as resp:
                    current_event = ""
                    async for line in resp.aiter_lines():
                        if line.startswith("event:"):
                            current_event = line[6:].strip()
                        elif line.startswith("data:"):
                            import json
                            try:
                                data = json.loads(line[5:].strip())
                            except Exception:
                                continue

                            if current_event == "approve":
                                level = data.get("level", "")
                                spider = data.get("spider", "")
                                command = data.get("command", "")
                                label = MINI_SPIDER.get(spider, spider)
                                icon = "🔐" if level == "privileged" else "🔒"
                                console.print(Panel(
                                    f"[bold yellow]{command}[/bold yellow]",
                                    title=f"{icon} {label} — {'PRIVILEGED' if level=='privileged' else 'APPROVAL NEEDED'}",
                                    border_style="yellow" if level == "privileged" else "red",
                                    padding=(0, 1),
                                ))

                            elif current_event == "exec":
                                # Command execution — show prominently
                                action = data.get("action", "")
                                spider = data.get("spider", "")
                                detail = data.get("detail", "")
                                label = MINI_SPIDER.get(spider, spider)
                                if action == "start":
                                    console.print(Panel(
                                        f"[bold]{detail}[/bold]",
                                        title=f"▶ {label} executing",
                                        border_style="yellow",
                                        padding=(0, 1),
                                    ))
                                elif action == "stdout" and detail.strip():
                                    console.print(f"  [dim]{detail[:300]}[/dim]")
                                elif action == "error":
                                    console.print(f"  [red]ERROR: {detail}[/red]")
                                elif action == "timeout":
                                    console.print(f"  [yellow]TIMEOUT: {detail}[/yellow]")
                                elif action == "done":
                                    console.print(f"  [green]{detail}[/green]")

                            elif current_event == "spider":
                                spider = data.get("spider", "")
                                text = data.get("text", "")
                                label = MINI_SPIDER.get(spider, spider)
                                console.print(f"  {label}: [dim]{text}[/dim]")

                            elif current_event == "token":
                                chunk = data.get("text", "")
                                if not session_id:
                                    session_id = data.get("session_id", "")

                                # Detect and skip routing tag
                                if chunk.startswith("*["):
                                    end = chunk.find("]*\n")
                                    if end > 0:
                                        agent = chunk[2:end].split("·")[0].strip()
                                        label = MINI_SPIDER.get(agent, agent)
                                        console.print(f"\n  {label}")
                                        continue

                                console.print(chunk, end="", highlight=False)

                            elif current_event == "done":
                                session_id = data.get("session_id", session_id)
                                xp = data.get("xp", {})
                                if xp and xp.get("xp_earned"):
                                    mult = f" ({xp['multiplier']}x)" if xp.get('multiplier', 1) > 1 else ""
                                    console.print(
                                        f"\n  [green]+{xp['xp_earned']} XP{mult}[/green] · "
                                        f"[red]Lv {xp.get('level', 0)}[/red] · "
                                        f"[white]{xp.get('total_xp', 0):,}[/white]"
                                    )
                                achs = data.get("achievements", [])
                                for a in achs:
                                    console.print(f"  [bold yellow]{a.get('icon', '🏆')} {a.get('name', '')}[/bold yellow]")

        except Exception as e:
            console.print(f"\n[red]Error: {e}[/red]")

        console.print()
