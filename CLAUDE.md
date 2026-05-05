# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Overview

This is a **personal workspace** located at `~/Desktop/Agents Downloads/` (previously the home directory itself was the git repo — it was moved here). The root `.gitignore` uses a **whitelist approach** (`*` + `!dir/`): everything is ignored unless explicitly allowed, so a new project directory must be added to the whitelist before it can be tracked. Only `project/`, `test/`, and `spider.Web/` are currently whitelisted — everything else in the project map below lives on disk as untracked working copies.

When a project has its own `CLAUDE.md` (e.g. `spider.Web/CLAUDE.md`, `claude-agent-app/CLAUDE.md`) or `AGENTS.md` (`hermes-agent/AGENTS.md`, root `AGENTS.md`), **that file is authoritative for that sub-project** — prefer it over this file for per-project commands, architecture, and pitfalls.

## Project Map

| Directory | What it is | Stack |
|-----------|-----------|-------|
| `project/` | NEON_ABYSS dual-arch Windows cross-compilation experiment (Makefile is WIP — contains literal `Write And Validate` placeholders and stray syntax) | C, Makefile, MinGW-w64 |
| `test/` | Godot 4.6 scratch project (`movement.gd` + icon) | GDScript, Godot |
| `uwm-integration/` | UWM auth token acquisition + refresh flows, invoked via a local serverless-style harness | Node.js, axios, xmlbuilder2 |
| `claude-agent-app/` | Terminal AI agent that maps and submits mortgage leads to the UWM portal and keeps Salesforce objects in sync (see its `CLAUDE.md`) | Bun, TypeScript |
| `sf-prod/` | **Active** Salesforce DX project (replaces the removed `salesforce-backup/`). Root `AGENTS.md` conventions apply here. `.aider.conf.yml` pins a local Ollama model | Salesforce DX, Apex, LWC, Aura, Jest |
| `spider.Web/` | Spider Web — local multi-agent AI platform, Opus orchestrator (see `spider.Web/CLAUDE.md`) | Python, FastAPI, Ollama, Next.js |
| `hermes-agent/` | Nous Research Hermes Agent — wired into spider.Web via a circuit-breaker ACP bridge (see `hermes-agent/AGENTS.md`) | Python, uv |
| `axolotl/` | LLM fine-tuning workspace (upstream axolotl layout: `examples/`, `docker/`, `src/`) | Python, YAML |
| `archive_sentinel_anime/` | Anime preservation + RAG pipeline. Has its own `.venv`; build order is defined by `registry.yaml` (11 ordered steps from ingest → normalize → evaluate) | Python, YAML, NLP/ML |
| `ai-dotfiles/` | AI assistant configs for JetBrains (AI Chat, Junie, Air) and Cursor (commands, plans, MCP) | Markdown, JSON |
| `work/` | Scratch / staging area. Holds phased Salesforce rollout scripts (`sf-prod-bootstrap/phase3-…phase9-…`) and a working-copy clone of `hermes-agent/` | mixed |
| `Solution1/` | Empty C# solution stub — **has its own nested `.git/`**, not part of the root repo | .NET, Rider |

## Toolchain

CachyOS (Arch-derivative). Python projects pin **Python 3.12.9 via pyenv** for per-project venvs. This is Step 1 of the CLI agentic coding cost-optimization rollout (plan at `/root/.claude/plans/distributed-plotting-moonbeam.md`); Steps 2–6 (Ollama model changes, Aider install, Hermes install, DeepSeek/Anthropic key wiring) land on their own branches.

### ⚠️ Do NOT run `pyenv global`
Arch's pacman hooks depend on the **system Python 3.14** shipped by the distro. Setting a pyenv shim as global will break package upgrades, AUR builds, and anything that invokes `/usr/bin/python` during `pacman` transactions. Keep `pyenv global` at `system`; use `pyenv shell 3.12.9` or per-project `.python-version` files only.

### Install blocks (user executes in their own terminal — not from Claude Code)

```bash
# Block 1 — build deps (CPython compile-time requirements)
sudo pacman -S --needed base-devel openssl zlib xz tk libffi readline ncurses sqlite bzip2 gdbm

# Block 2 — pyenv itself
sudo pacman -S --needed pyenv

# Block 3 — idempotent rc insert (sentinel-guarded so re-running is a no-op)
#   Inserted into ~/.bashrc, ~/.zshrc, and fish config between:
#     # >>> pyenv init (managed) >>>
#     ...
#     # <<< pyenv init (managed) <<<
#   Block sets PYENV_ROOT="$HOME/.pyenv", prepends $PYENV_ROOT/bin to PATH,
#   and runs `pyenv init - <shell>` for interactive shells.

# Block 4 — pick up the new env
source ~/.bashrc                # or ~/.zshrc / exec fish
pyenv root                      # should print the PYENV_ROOT path (see ~/.bashrc)

# Block 5 — install the interpreter (5–10 min compile)
pyenv install 3.12.9

# Block 6 — verify (all five lines should print OK; pyenv global stays system)
pyenv versions                  # shows 3.12.9 installed
pyenv global                    # must still print: system
pyenv shell 3.12.9 && python --version    # Python 3.12.9
python -c 'import ssl, ctypes, sqlite3, lzma, bz2, readline, _tkinter'   # stdlib smoke
which python                    # resolves through the pyenv shim
```

**Rationale for the docs-only commit:** `~/.pyenv/`, `~/.bashrc`, `~/.zshrc`, and the fish config are all outside the root `.gitignore` whitelist — no install artifact is trackable. This `CLAUDE.md` note is the only reviewable deliverable and preserves the toolchain decision in-repo so Steps 2–6 can reference it.

## Build & Run Commands

### project/ (NEON_ABYSS)
```bash
cd project && make build    # Cross-compile for win32 + win64 (Makefile is currently WIP)
cd project && make clean    # Remove build artifacts
```

### uwm-integration/
```bash
cd uwm-integration && npm run test:auth-token      # Invokes run-local.js with events/auth-token.json
cd uwm-integration && npm run test:auth-refresh    # Invokes run-local.js with events/auth-refresh.json
cd uwm-integration && node run-local.js <handler> <event.json>
```
Requires `.env` with UWM credentials (not committed).

### claude-agent-app/
Uses **Bun**, not Node. See `claude-agent-app/CLAUDE.md` for the full substitution list (no `dotenv/config`, prefer `Bun.serve`/`Bun.file`/`bun:sqlite`/`Bun.sql`/`Bun.redis`, `bun test` not jest/vitest).
```bash
cd claude-agent-app && bun install
cd claude-agent-app && bun start                          # default overview prompt
cd claude-agent-app && bun run src/index.ts "<prompt>"    # one-shot run
cd claude-agent-app && bun run src/index.ts --resume <sessionId> "<prompt>"
cd claude-agent-app && bun run review                     # runs code-reviewer subagent
cd claude-agent-app && bun run typecheck
```

### sf-prod/ (Salesforce DX)
Root `AGENTS.md` documents the conventions (short prefixed commits like `SF: …`, commit `manifest(s)` used, `SF_USE_GENERIC_UNIX_KEYCHAIN=true` on Linux to avoid `secret-tool` keychain issues).
```bash
cd sf-prod && npm install                     # eslint, prettier, sfdx-lwc-jest, husky
cd sf-prod && npm run lint                    # ESLint on aura/ + lwc/
cd sf-prod && npm test                        # sfdx-lwc-jest (alias for test:unit)
cd sf-prod && npm run test:unit:watch         # watch mode
cd sf-prod && npm run test:unit:coverage      # coverage report
cd sf-prod && npm run prettier                # format .cls/.trigger/.xml/etc
cd sf-prod && sf project retrieve start -x manifest/<name>.xml -o <org>
cd sf-prod && sf project deploy start --dry-run -o prod --manifest manifest/<name>.xml
cd sf-prod && sf apex run test -o <org> --test-level RunLocalTests
```
To run a single LWC Jest test: `npx sfdx-lwc-jest -- <path/to/test.js>` from `sf-prod/`. An `.aider.conf.yml` is committed — Aider defaults to `ollama/qwen2.5-coder:7b` with a reduced repo map.

### spider.Web/ (Spider Web)
See `spider.Web/CLAUDE.md` for full architecture (Opus orchestrator, core agents, GPU scheduler, circuit breaker, non-obvious rules).
```bash
cd spider.Web && source .venv/bin/activate
hub serve                    # API server on :8420
hub chat                     # Interactive chat REPL
hub agents list              # Show agents and models
hub models list              # Show Ollama models
hub setup                    # Re-run API key setup
docker compose up -d         # Postgres :5434 + Redis :6380
alembic upgrade head         # Migrations
```
Works in local-only mode without API keys; `.env` is optional.

### hermes-agent/
See `hermes-agent/AGENTS.md` for module layout, the `AIAgent` loop, slash-command registry, tool-addition pattern, skin engine, and profile/`HERMES_HOME` rules.
```bash
cd hermes-agent && source venv/bin/activate
python -m pytest tests/ -q                   # Full suite (~3000 tests, ~3 min)
python -m pytest tests/test_model_tools.py -q
hermes                                        # Interactive CLI
hermes model | tools | setup | doctor | gateway
```
User config lives at `~/.hermes/config.yaml` and `~/.hermes/.env` (or `~/.hermes/profiles/<name>/…` when a profile is active).

### axolotl/
Upstream axolotl-ai-cloud layout (fine-tuning framework). Installs an `axolotl` CLI entry point.
```bash
cd axolotl && pip install -e .                # editable install into current venv
axolotl preprocess <config.yaml>              # tokenize/pack dataset
axolotl train <config.yaml>                   # fine-tune
axolotl inference <config.yaml>               # chat with trained model
docker compose -f docker-compose.yaml up      # GPU container path
pytest tests/ -q                              # run unit tests
```
Config YAMLs live under `examples/<model>/` (e.g. `examples/qwen3.5/`, `examples/glm45/`).

### archive_sentinel_anime/
Python scripts under `scripts/`. Follow `registry.yaml`'s 11-step `build_order` (ingest → normalize → generate gold RAG → eval). Has its own `.venv`.

### test/ (Godot)
Open in Godot 4.6. Export preset is configured for Windows Desktop.

## Architecture Notes

- **UWM / mortgage-lead flow spans three directories** — `uwm-integration/` handles auth token acquisition + refresh (serverless-style harness), `claude-agent-app/` is the agent that maps leads and submits them via that auth, and `sf-prod/` holds the Salesforce metadata (Apex controllers like `UwmLoanCreateController`, LWCs, Flows) that the lead write-back targets. When debugging end-to-end lead flow, expect to touch all three.
- **uwm-integration** uses `run-local.js` as a harness that loads event JSON files from `events/` and routes to a handler — mimicking a serverless invocation pattern locally. Scripts in `package.json` are thin wrappers around this.
- **spider.Web ↔ hermes-agent** are wired via an ACP (Agentic Client Protocol) bridge with a circuit breaker (see recent commit `c62f51b feat(spider.Web): wire Hermes ACP bridge with circuit breaker`); the circuit-breaker rules in `spider.Web/CLAUDE.md` (2× 429 → 5 min cooldown) are authoritative — do not retry-loop around it.
- **archive_sentinel_anime** follows the 11-step pipeline in `registry.yaml`; steps are linear, and `pointer_only: true` sources (e.g. `discord`) must not be snapshotted locally.
- **Root `package.json`** (at the repo root) has shared deps (`axios`, `dotenv`, `xmlbuilder2`, `@openai/codex`, `nodemon`, stylelint) — it is **not** a project of its own; per-project `package.json` files take precedence.
- **Root `AGENTS.md`** was written for the removed `salesforce-backup/`. Its guidance (commit style, prettier-as-source-of-truth, `SF_USE_GENERIC_UNIX_KEYCHAIN=true`, don't commit large `.retrieved/` outputs) now applies to `sf-prod/`.

## Cross-cutting Rules

- **Automated research/spider agents in `spider.Web/` MUST use local Ollama only** — cloud APIs (Anthropic/OpenAI) are reserved for interactive user chat. Crossing that line in an automated loop is how you rack up bills; see `spider.Web/CLAUDE.md`.
- **`spider.Web/src/agentic_hub/core/cloud_client.py` circuit breaker is authoritative** — 2× 429 → 5-minute cooldown. Do not wrap retries around it; let the breaker own cooldown state.
- **UWM pricing auto-reprice only fires after the LO has clicked Get Price Quote once** — never auto-reprice on first load. Relevant to any change in `claude-agent-app/` or `sf-prod/`'s UWM flow controllers.
- **`.gitignore` is a whitelist — new top-level dirs are invisible to git until added.** Adding `foo/` to the repo requires `!foo/` (and usually `!foo/**`) in `.gitignore`. Untracked active directories (`sf-prod/`, `hermes-agent/`, `axolotl/`, `claude-agent-app/`, `archive_sentinel_anime/`, `ai-dotfiles/`, `work/`) live on disk deliberately outside the whitelist — don't "fix" that by whitelisting them without asking.

## Git Conventions

- Single branch (`main`), single remote.
- `.gitignore` is a whitelist — to track a new project directory, add `!<dir>/` (and usually `!<dir>/**`) explicitly. Currently whitelisted: `project/`, `test/`, `spider.Web/`.
- Commit-subject style varies by sub-project. For `sf-prod/` follow the short prefixed style documented in `AGENTS.md` (`SF: …`, `backup: …`, `deps: …`); `spider.Web/` uses Conventional Commits (`feat(spider.Web): …`, `fix: …`).
- Git user: `emperorabraxas` (email `bobbywolf24@gmail.com` in `.gitconfig`). `pull.rebase = true`, `rerere.enabled = true`, delta is the pager with side-by-side diffs.
- `Solution1/` has its own `.git/` — don't treat its changes as part of this repo.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **Spider-Web** (2726 symbols, 5032 relationships, 241 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> If any GitNexus tool warns the index is stale, run `npx gitnexus analyze` in terminal first.

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `gitnexus_impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `gitnexus_detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `gitnexus_query({query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `gitnexus_context({name: "symbolName"})`.

## Never Do

- NEVER edit a function, class, or method without first running `gitnexus_impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `gitnexus_rename` which understands the call graph.
- NEVER commit changes without running `gitnexus_detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/Spider-Web/context` | Codebase overview, check index freshness |
| `gitnexus://repo/Spider-Web/clusters` | All functional areas |
| `gitnexus://repo/Spider-Web/processes` | All execution flows |
| `gitnexus://repo/Spider-Web/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
