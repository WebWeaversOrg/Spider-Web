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
    ┌─────[cyan]●[/cyan]─────[bold red]●[/bold red]─────[purple]●[/purple]─────┐
    │[dim]DATA[/dim]   [dim]ROOT[/dim]   [dim]DEEP[/dim] │
    │[dim]MINE[/dim]   [dim]NODE[/dim]   [dim] WEB[/dim] │
    ├─────[green]●[/green]─────[red]●[/red]─────[yellow]●[/yellow]─────┤
    │[dim]COMP[/dim] [bold red]BACKBONE[/bold red] [dim] BOT[/dim] │
    │[dim]ILER[/dim] [dim]spider.Web[/dim] [dim] NET[/dim] │
    ├─────[yellow]●[/yellow]─────[green]●[/green]─────[#ff6b6b]●[/#ff6b6b]─────┤
    │[dim]DARK[/dim]  [dim] THE[/dim]   [dim]ZERO[/dim] │
    │[dim]ROOM[/dim]  [dim]VAULT[/dim]  [dim] DAY[/dim] │
    └─────────────────────┘
    [dim]     サイバークローラー[/dim][/red]"""

MINI_SPIDER = {
    "scholar": "[cyan]🕷 Scraper[/cyan]",
    "oracle": "[purple]🕷 Proxy[/purple]",
    "automator": "[yellow]🕷 Cron[/yellow]",
    "code_team": "[red]🕷 Payload[/red]",
    "cockpit": "[bold red]🕷 Root[/bold red]",
    "money_maker": "[green]🐺 Wolf[/green]",
    "manager": "[bold red]🧠 Router[/bold red]",
    "pipeline": "[yellow]🔗 Pipeline[/yellow]",
    "dag": "[yellow]🕸️ DAG[/yellow]",
    "warroom": "[red]⚔️ Exploit[/red]",
    "lab": "[#ff6b6b]🕷 Zero[/#ff6b6b]",
    "ops": "[red]🕷 Router[/red]",
}

SPIDER_WORKING = {
    "scholar": "🕷 ···scraping···",
    "oracle": "🕷 ···proxying···",
    "automator": "🕷 ···executing···",
    "code_team": "🕷 ···compiling···",
    "money_maker": "🐺 ···hunting···",
    "lab": "🕷 ···testing···",
    "ops": "🕷 ···routing···",
}


def build_status_bar(stats: dict | None, metrics: dict | None = None) -> str:
    """Build a one-line status bar with operational metrics."""
    if not stats:
        return "[dim]Loading...[/dim]"
    xp = stats.get("total_xp", 0)
    lvl = stats.get("level", 0)
    streak = stats.get("streak", {}).get("current", 0)
    parts = [f"[bold red]Lv {lvl}[/bold red]", f"[white]{xp:,} XP[/white]", f"[yellow]🔥{streak}[/yellow]"]
    if metrics:
        active = metrics.get("agents_active", 0)
        total = metrics.get("agents_total", 9)
        parts.append(f"[cyan]🕷 {active}/{total}[/cyan]")
        uptime = metrics.get("uptime_hours", 0)
        if uptime:
            parts.append(f"[dim]⏱{uptime}h[/dim]")
    return " · ".join(parts)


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

    # Get initial stats + metrics
    stats = None
    metrics = None
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{HUB_BASE}/api/game/stats")
            stats = r.json()
            r2 = await c.get(f"{HUB_BASE}/api/metrics")
            metrics = r2.json()
    except Exception:
        pass

    # Print persistent header
    console.print(WEB_HEADER)
    console.print(f"  {build_status_bar(stats, metrics)}")
    console.print("[dim]  Commands: /vault (Wolf) · /council (Exploit) · /dashboard · /new · /quit[/dim]\n")

    session_id = None
    force_agent = None

    while True:
        try:
            prompt_label = "[green]vault >[/green] " if force_agent == "money_maker" else "[bold red]you >[/bold red] "
            user_input = console.input(prompt_label).strip()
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
            force_agent = None
            console.print("[dim]New conversation.[/dim]\n")
            continue
        if user_input.lower() in ("/vault", "/money", "/mm"):
            force_agent = "money_maker"
            console.print("[green]🐺 Entered The Vault — Wolf is hunting. /exit_vault to leave.[/green]\n")
            continue
        if user_input.lower() in ("/exit_vault", "/ev"):
            force_agent = None
            console.print("[dim]Left The Vault — normal routing.[/dim]\n")
            continue
        if user_input.lower() in ("/council", "/warroom", "/war"):
            user_input = "/council " + (user_input.split(None, 1)[1] if " " in user_input else "What should we focus on?")
            force_agent = "warroom"
        if user_input.lower() in ("/dashboard", "/web", "/open"):
            import webbrowser
            webbrowser.open(f"{HUB_BASE}")
            console.print("[dim]🕸 Opening dashboard in browser...[/dim]\n")
            continue
        if user_input.lower() == "/status":
            try:
                async with httpx.AsyncClient(timeout=5) as c:
                    r = await c.get(f"{HUB_BASE}/api/config")
                    cfg = r.json()
                    r2 = await c.get(f"{HUB_BASE}/api/game/stats")
                    st = r2.json()
                    r3 = await c.get(f"{HUB_BASE}/api/metrics")
                    mt = r3.json()
                console.print(f"  Mode: {cfg.get('mode', '?')} | Spiders: {mt.get('agents_active', 0)}/{mt.get('agents_total', 9)} active")
                console.print(f"  {build_status_bar(st, mt)}\n")
            except Exception:
                console.print("[dim]Could not fetch status.[/dim]\n")
            continue
        if user_input.lower() == "/help":
            console.print("[dim]Commands:[/dim]")
            console.print("  /vault       Enter Wolf mode (The Vault)")
            console.print("  /council     Dark Room — all spiders strategize")
            console.print("  /dashboard   Open web dashboard in browser")
            console.print("  /status      Show system status")
            console.print("  /new         New conversation")
            console.print("  /quit        Exit\n")
            continue

        # Show spider activity
        if force_agent and force_agent in SPIDER_WORKING:
            console.print(f"  [dim]{SPIDER_WORKING[force_agent]}[/dim]")

        # Stream response
        params = {"message": user_input}
        if session_id:
            params["session_id"] = session_id
        if force_agent:
            params["force_agent"] = force_agent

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
