"""Model management CLI commands."""
from __future__ import annotations

import asyncio

import httpx
import typer
from rich.console import Console
from rich.table import Table

console = Console()
models_app = typer.Typer(help="Manage local models")

HUB_BASE = "http://localhost:8420"


def _format_size(size_bytes: int) -> str:
    if size_bytes == 0:
        return "—"
    gb = size_bytes / (1024 ** 3)
    if gb >= 1:
        return f"{gb:.1f} GB"
    return f"{size_bytes / (1024 ** 2):.0f} MB"


async def _list_models():
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.get(f"{HUB_BASE}/api/models")
        resp.raise_for_status()
        data = resp.json()

    table = Table(title="Ollama Models", border_style="cyan")
    table.add_column("Name", style="bold green")
    table.add_column("Size", justify="right")
    table.add_column("Family", style="dim")
    table.add_column("Parameters", style="dim")

    for m in data["models"]:
        details = m.get("details", {})
        table.add_row(
            m["name"],
            _format_size(m.get("size", 0)),
            details.get("family", "—"),
            details.get("parameter_size", "—"),
        )

    console.print(table)


async def _running_models():
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.get(f"{HUB_BASE}/api/models/running")
        resp.raise_for_status()
        data = resp.json()

    tracked = data.get("tracked_model", "none")
    running = data.get("running_models", [])
    console.print(f"[bold]Tracked:[/bold] {tracked}")
    console.print(f"[bold]In VRAM:[/bold] {', '.join(running) or 'none'}")


@models_app.command("list")
def list_models():
    """List all locally available models."""
    asyncio.run(_list_models())


@models_app.command("running")
def running():
    """Show which models are currently loaded in GPU memory."""
    asyncio.run(_running_models())


@models_app.command("pull")
def pull_model(
    name: str = typer.Argument(..., help="Model name to pull (e.g., qwen2.5:7b)"),
):
    """Pull a model from the Ollama registry."""
    from agentic_hub.core.ollama_client import OllamaClient

    async def _pull():
        client = OllamaClient()
        console.print(f"[cyan]Pulling {name}...[/cyan]")
        try:
            async for status in client.pull_model(name):
                console.print(f"  {status}", end="\r")
            console.print(f"\n[green]✓ {name} pulled successfully[/green]")
        except Exception as e:
            console.print(f"[red]Error: {e}[/red]")
        finally:
            await client.close()

    asyncio.run(_pull())
