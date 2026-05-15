Run a health check across the Spider-Web development environment.

Check each item below and report results in a compact table. Use the exact commands shown — do not improvise alternatives.

## Services

```bash
curl -s http://localhost:8420/health >/dev/null 2>&1 && echo "spider.Web API: UP" || echo "spider.Web API: DOWN"
docker ps --format '{{.Names}} {{.Status}}' 2>/dev/null | grep -E 'postgres|redis' || echo "Docker containers: not running"
```

## Tools

```bash
node --version 2>/dev/null || echo "node: not found"
bun --version 2>/dev/null || echo "bun: not found"
ollama --version 2>/dev/null || echo "ollama: not found"
sf --version 2>/dev/null || echo "sf: not found"
```

## Git

```bash
git status --short
```

Report results as a markdown table with columns: Check, Status. Flag anything that is DOWN or missing.
