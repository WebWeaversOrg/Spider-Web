"""Stats CLI command — gamification data (placeholder until Phase 2)."""
from __future__ import annotations

import typer
from rich.console import Console
from rich.panel import Panel

console = Console()


def stats_command():
    """Show your gamification stats (XP, level, streaks, achievements)."""
    console.print(
        Panel(
            "[yellow]Gamification not yet active.[/yellow]\n"
            "Stats will appear here once the gamification engine is implemented.\n\n"
            "[dim]Coming soon: XP, levels, streaks, achievements[/dim]",
            title="[bold cyan]Stats[/bold cyan]",
            border_style="cyan",
        )
    )
