# Agentic Hub

Local multi-agent AI platform. Opus orchestrates everything — routes to local models (Ollama) for research/chat/automation, and runs Opus ↔ Codex collaborative coding for code tasks.

## Stack
- **Backend**: Python FastAPI (src/agentic_hub/)
- **Frontend**: Next.js (web/) — cyberpunk/neon abyss theme
- **CLI**: Typer (`hub` command)
- **Models**: Ollama (local) + Anthropic API (Opus) + OpenAI API (Codex)
- **DB**: Postgres :5434, Redis :6380

## Commands
```bash
# Dev server
cd spider.Web && source .venv/bin/activate
uvicorn agentic_hub.main:app --reload --port 8420

# CLI
hub chat                    # Interactive chat
hub agents list             # Show agents and their models
hub models list             # Show available models
hub stats                   # Gamification stats

# Infrastructure
docker compose up -d        # Start Postgres + Redis
alembic upgrade head        # Run migrations
```

## Architecture
- `core/orchestrator.py` — Opus brain: classifies user input, routes to agents, verifies results
- `core/code_team.py` — Opus ↔ Codex multi-turn coding collaboration
- `core/ollama_client.py` — Async wrapper for Ollama HTTP API
- `core/cloud_client.py` — Cloud LLM clients with circuit breaker (trips after 2× 429s, 5 min cooldown)
- `core/gpu_scheduler.py` — Single-GPU model loading/unloading coordinator
- `agents/` — Local model agents (Scholar, Automator, Oracle, Money Maker, War Room, plus 9 identity spiders: Root/Scraper/Proxy/Payload/Router/Cron/Wolf/Exploit/Zero)
- `config/models.yaml` — Agent ↔ model mapping (user-configurable)

## Non-Obvious Rules
- **Automated research spiders MUST use local Ollama only** — never cloud APIs. Cloud is reserved for interactive user chat.
- **Local-only mode works without API keys** — `.env` is optional; missing keys disable cloud providers, everything else still runs.
- **Circuit breaker is authoritative** — don't retry-loop around 429s; let `cloud_client.py` handle cooldown.
- **Auto-reprice only fires after LO has clicked Get Price Quote at least once** (UWM pricing flow; never auto-reprice on first load).

## AWS Fast Path (Latency)
- Default to the fast settings + patterns in `docs/skills/aws-fast.md`.
- Rules of thumb: always add `--no-cli-pager`, always use `--query` to shrink payloads, always time-bound logs, prefer `query` over `scan`.
