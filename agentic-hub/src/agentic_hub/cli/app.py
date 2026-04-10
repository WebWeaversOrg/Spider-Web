"""Main CLI application — the `hub` command."""
from __future__ import annotations

import typer

from agentic_hub.cli.chat import chat_command
from agentic_hub.cli.agents import agents_app
from agentic_hub.cli.models import models_app
from agentic_hub.cli.stats import stats_command
from agentic_hub.cli.setup import needs_setup, run_setup

app = typer.Typer(
    name="hub",
    help="Spider Web — Local multi-agent AI platform with Opus orchestration",
    no_args_is_help=True,
)


@app.callback()
def main_callback():
    """Check for first-launch setup before any command."""
    if needs_setup():
        run_setup()


# Register sub-commands
app.command("chat")(chat_command)
app.command("stats")(stats_command)
app.add_typer(agents_app, name="agents")
app.add_typer(models_app, name="models")


@app.command("setup")
def setup_command():
    """Re-run the first-launch setup wizard."""
    run_setup()


@app.command("serve")
def serve(
    host: str = typer.Option("0.0.0.0", help="Host to bind to"),
    port: int = typer.Option(8420, help="Port to listen on"),
    reload: bool = typer.Option(False, help="Enable auto-reload for development"),
):
    """Start the Spider Web API server."""
    import uvicorn
    uvicorn.run(
        "agentic_hub.main:app",
        host=host,
        port=port,
        reload=reload,
    )


if __name__ == "__main__":
    app()
