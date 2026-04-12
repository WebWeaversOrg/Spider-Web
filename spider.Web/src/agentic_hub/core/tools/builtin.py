"""Built-in tools — wrap existing spider.Web capabilities as schema-defined tools."""
from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import Any

from agentic_hub.core.tools.base import BaseTool, ToolParameter, ToolResult

logger = logging.getLogger(__name__)


class ShellTool(BaseTool):
    """Execute shell commands in the persistent sandbox."""

    @property
    def name(self) -> str:
        return "shell"

    @property
    def description(self) -> str:
        return (
            "Execute a shell command on the user's machine. Commands run in a persistent "
            "bash session (cd and env vars persist between calls). Dangerous commands are "
            "blocked. Privileged commands (sudo, systemctl) require user approval."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("command", "string", "The shell command to execute"),
            ToolParameter("cwd", "string", "Working directory (optional, persists)", required=False),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import execute
        command = kwargs.get("command", "")
        cwd = kwargs.get("cwd")
        if not command.strip():
            return ToolResult(output="", success=False, error="Empty command")
        start = time.monotonic()
        result = await execute(command, cwd=cwd)
        elapsed_ms = int((time.monotonic() - start) * 1000)
        output_parts = []
        if result.stdout:
            output_parts.append(result.stdout)
        if result.stderr and result.returncode != 0:
            output_parts.append(f"STDERR: {result.stderr[:500]}")
        if result.timed_out:
            output_parts.append("TIMED OUT")
        output = "\n".join(output_parts) or "(no output)"
        return ToolResult(
            output=output,
            success=result.returncode == 0,
            error=result.stderr[:200] if result.returncode != 0 else None,
            metadata={"returncode": result.returncode, "latency_ms": elapsed_ms},
        )


class ReadFileTool(BaseTool):
    """Read file contents from the filesystem."""

    @property
    def name(self) -> str:
        return "read_file"

    @property
    def description(self) -> str:
        return (
            "Read the contents of a file. Path-restricted to project directories. "
            "Returns up to 50KB of content. Use for reading source code, configs, "
            "logs, and data files."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("path", "string", "Absolute or relative path to the file"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import read_file
        path = kwargs.get("path", "")
        if not path:
            return ToolResult(output="", success=False, error="No path specified")
        content = await read_file(path)
        is_error = content.startswith("Access denied") or content.startswith("Error reading")
        return ToolResult(
            output=content,
            success=not is_error,
            error=content if is_error else None,
            metadata={"path": path, "bytes": len(content)},
        )


class WriteFileTool(BaseTool):
    """Write content to a file."""

    @property
    def name(self) -> str:
        return "write_file"

    @property
    def description(self) -> str:
        return (
            "Write content to a file. Path-restricted to project directories. "
            "Creates the file if it doesn't exist, overwrites if it does. "
            "Use for creating or modifying source code, configs, and data files."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("path", "string", "Absolute or relative path to write"),
            ToolParameter("content", "string", "The content to write to the file"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import write_file
        path = kwargs.get("path", "")
        content = kwargs.get("content", "")
        if not path:
            return ToolResult(output="", success=False, error="No path specified")
        result = await write_file(path, content)
        is_error = result.startswith("Access denied") or result.startswith("Error writing")
        return ToolResult(
            output=result,
            success=not is_error,
            error=result if is_error else None,
            metadata={"path": path, "bytes_written": len(content)},
        )


class ListDirectoryTool(BaseTool):
    """List contents of a directory."""

    @property
    def name(self) -> str:
        return "list_dir"

    @property
    def description(self) -> str:
        return (
            "List files and directories at a given path. Returns file names, sizes, "
            "and permissions. Use to explore directory structure before reading files."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("path", "string", "Directory path to list (default: current dir)", required=False, default="."),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import list_dir
        path = kwargs.get("path", ".")
        content = await list_dir(path)
        is_error = "No such file or directory" in content or "Permission denied" in content
        return ToolResult(
            output=content,
            success=not is_error,
            error=content if is_error else None,
            metadata={"path": path},
        )


class WebFetchTool(BaseTool):
    """Fetch content from a URL."""

    @property
    def name(self) -> str:
        return "web_fetch"

    @property
    def description(self) -> str:
        return (
            "Fetch the content of a web URL via HTTP GET. Returns the response body "
            "(text or JSON). Use for retrieving documentation, API data, or web pages. "
            "Timeout: 30 seconds. Max response: 50KB."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("url", "string", "The URL to fetch"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        import httpx
        url = kwargs.get("url", "")
        if not url:
            return ToolResult(output="", success=False, error="No URL specified")
        if not url.startswith(("http://", "https://")):
            return ToolResult(output="", success=False, error="URL must start with http:// or https://")
        start = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
                resp = await client.get(url, headers={"User-Agent": "SpiderWeb/1.0"})
                elapsed_ms = int((time.monotonic() - start) * 1000)
                body = resp.text[:50000]
                return ToolResult(
                    output=body,
                    success=resp.status_code < 400,
                    error=f"HTTP {resp.status_code}" if resp.status_code >= 400 else None,
                    metadata={"status": resp.status_code, "latency_ms": elapsed_ms, "bytes": len(body)},
                )
        except httpx.TimeoutException:
            return ToolResult(output="", success=False, error="Request timed out (30s)")
        except Exception as e:
            return ToolResult(output="", success=False, error=str(e)[:200])


class RAGSearchTool(BaseTool):
    """Search the local knowledge base using RAG."""

    @property
    def name(self) -> str:
        return "rag_search"

    @property
    def description(self) -> str:
        return (
            "Search the local RAG knowledge base for relevant code, documentation, or "
            "data. Uses vector similarity to find the most relevant chunks from indexed "
            "files. Returns matched content with source file paths."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("query", "string", "Natural language search query"),
            ToolParameter("top_k", "integer", "Number of results to return (default: 5)", required=False, default=5),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        query = kwargs.get("query", "")
        top_k = kwargs.get("top_k", 5)
        if not query:
            return ToolResult(output="", success=False, error="No query specified")
        try:
            from agentic_hub.core.rag import RAGPipeline
            rag = RAGPipeline()
            results = await rag.query(query, top_k=top_k)
            if not results:
                return ToolResult(output="No relevant results found.", success=True, metadata={"chunks": 0})
            context = rag.build_context(results)
            return ToolResult(
                output=context,
                success=True,
                metadata={"chunks": len(results)},
            )
        except Exception as e:
            return ToolResult(output="", success=False, error=f"RAG query failed: {e}")


class PythonEvalTool(BaseTool):
    """Evaluate a Python expression safely."""

    @property
    def name(self) -> str:
        return "python_eval"

    @property
    def description(self) -> str:
        return (
            "Evaluate a Python expression and return the result. Useful for calculations, "
            "data transformations, and string operations. Restricted to safe operations — "
            "no file I/O, no imports, no exec/eval nesting."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("expression", "string", "Python expression to evaluate"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        expression = kwargs.get("expression", "")
        if not expression:
            return ToolResult(output="", success=False, error="No expression specified")

        # Block dangerous builtins
        BLOCKED = {"exec", "eval", "compile", "__import__", "open", "input",
                    "breakpoint", "exit", "quit", "globals", "locals", "vars",
                    "setattr", "delattr", "getattr"}
        for blocked in BLOCKED:
            if blocked in expression:
                return ToolResult(output="", success=False, error=f"Blocked: {blocked} not allowed")

        safe_globals = {"__builtins__": {
            "len": len, "range": range, "int": int, "float": float, "str": str,
            "bool": bool, "list": list, "dict": dict, "set": set, "tuple": tuple,
            "min": min, "max": max, "sum": sum, "abs": abs, "round": round,
            "sorted": sorted, "reversed": reversed, "enumerate": enumerate,
            "zip": zip, "map": map, "filter": filter, "any": any, "all": all,
            "isinstance": isinstance, "type": type, "repr": repr,
            "True": True, "False": False, "None": None,
        }}

        try:
            result = eval(expression, safe_globals, {})
            return ToolResult(output=str(result), success=True)
        except Exception as e:
            return ToolResult(output="", success=False, error=f"Eval error: {e}")


class EntitySearchTool(BaseTool):
    """Search the entity knowledge graph for cross-session knowledge."""

    @property
    def name(self) -> str:
        return "entity_search"

    @property
    def description(self) -> str:
        return (
            "Search the entity knowledge graph for information about people, projects, "
            "stocks, tools, or concepts remembered from previous conversations. "
            "Returns entity details, relationships, and recent mentions."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("query", "string", "Entity name or keyword to search for"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        query = kwargs.get("query", "")
        if not query:
            return ToolResult(output="", success=False, error="No query specified")

        try:
            from agentic_hub.core.entity_memory import get_entity_memory
            em = get_entity_memory()

            # Direct lookup
            entity = await em.query_entity(query)
            if entity:
                lines = [f"**{entity['name']}** ({entity['type']})"]
                if entity.get("description"):
                    lines.append(f"Description: {entity['description']}")
                lines.append(f"Mentions: {entity['mention_count']}")
                if entity.get("relations"):
                    lines.append("Relations:")
                    for rel in entity["relations"][:10]:
                        if "target" in rel:
                            lines.append(f"  → {rel['type']} → {rel['target']}")
                        elif "source" in rel:
                            lines.append(f"  ← {rel['source']} → {rel['type']}")
                return ToolResult(output="\n".join(lines), success=True)

            # No exact match — try related entities
            related = await em.get_related_entities(query, depth=1)
            if related:
                lines = [f"No exact match for '{query}', but found related:"]
                for r in related[:5]:
                    lines.append(f"- **{r['name']}** ({r['type']}): {r.get('description', '')}")
                return ToolResult(output="\n".join(lines), success=True)

            return ToolResult(output=f"No entities found matching '{query}'", success=True)

        except Exception as e:
            return ToolResult(output="", success=False, error=f"Entity search error: {e}")


class EditFileTool(BaseTool):
    """Surgical file editing — replace specific text without rewriting the whole file."""

    @property
    def name(self) -> str:
        return "edit_file"

    @property
    def description(self) -> str:
        return (
            "Edit a file by replacing specific text. Provide the exact text to find "
            "and the replacement text. Fails if the text is not found or is ambiguous. "
            "Use replace_all=true to replace all occurrences."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("path", "string", "Path to the file to edit", required=True),
            ToolParameter("old_text", "string", "Exact text to find and replace", required=True),
            ToolParameter("new_text", "string", "Replacement text", required=True),
            ToolParameter("replace_all", "boolean", "Replace all occurrences (default: false)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import edit_file
        path = kwargs.get("path", "")
        old_text = kwargs.get("old_text", "")
        new_text = kwargs.get("new_text", "")
        replace_all = kwargs.get("replace_all", False)
        if not path or not old_text:
            return ToolResult(output="", success=False, error="path and old_text required")
        result = await edit_file(path, old_text, new_text, replace_all)
        is_error = result.startswith("Error")
        return ToolResult(output=result, success=not is_error, error=result if is_error else None)


class GlobTool(BaseTool):
    """Find files by glob pattern across the codebase."""

    @property
    def name(self) -> str:
        return "glob"

    @property
    def description(self) -> str:
        return (
            "Find files matching a glob pattern. Supports ** for recursive matching. "
            "Examples: '**/*.py' finds all Python files, 'src/**/*.ts' finds TypeScript in src/."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("pattern", "string", "Glob pattern (e.g. **/*.py, src/**/*.ts)", required=True),
            ToolParameter("path", "string", "Base directory to search in (default: current project)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import glob_files
        pattern = kwargs.get("pattern", "")
        path = kwargs.get("path", ".")
        if not pattern:
            return ToolResult(output="", success=False, error="pattern required")
        result = await glob_files(pattern, path)
        is_error = result.startswith("Glob error") or result.startswith("Access denied")
        return ToolResult(output=result, success=not is_error, error=result if is_error else None)


class GrepTool(BaseTool):
    """Search file contents with regex."""

    @property
    def name(self) -> str:
        return "grep"

    @property
    def description(self) -> str:
        return (
            "Search file contents using regex patterns. Returns matching lines with "
            "file path, line number, and content. Supports case-insensitive search "
            "and file type filtering."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("pattern", "string", "Regex pattern to search for", required=True),
            ToolParameter("path", "string", "Directory or file to search in (default: current project)"),
            ToolParameter("case_sensitive", "boolean", "Case-sensitive search (default: true)"),
            ToolParameter("file_glob", "string", "Filter files by glob (e.g. *.py, *.ts)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import grep_search
        pattern = kwargs.get("pattern", "")
        path = kwargs.get("path", ".")
        case = kwargs.get("case_sensitive", True)
        file_glob = kwargs.get("file_glob", "")
        if not pattern:
            return ToolResult(output="", success=False, error="pattern required")
        result = await grep_search(pattern, path, case, file_glob)
        is_error = result.startswith("Search error") or result.startswith("Access denied")
        return ToolResult(output=result, success=not is_error, error=result if is_error else None)


class GitTool(BaseTool):
    """Git version control operations."""

    @property
    def name(self) -> str:
        return "git"

    @property
    def description(self) -> str:
        return (
            "Run git commands: status, diff, add, commit, push, pull, log, branch, "
            "checkout, stash, show, remote, fetch, tag. Destructive operations "
            "(force-push, reset --hard, clean -f) are blocked."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("command", "string", "Git subcommand: status, diff, add, commit, push, log, branch, etc.", required=True),
            ToolParameter("args", "string", "Additional arguments (e.g. '-m \"commit message\"', '--oneline -10', 'src/file.py')"),
            ToolParameter("cwd", "string", "Working directory (default: spider.Web project root)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        from agentic_hub.core.sandbox import git_cmd
        command = kwargs.get("command", "")
        args = kwargs.get("args", "")
        cwd = kwargs.get("cwd", "")
        if not command:
            return ToolResult(output="", success=False, error="command required")
        result = await git_cmd(command, args, cwd)
        is_error = result.startswith("Blocked") or result.startswith("Git error") or "not allowed" in result
        return ToolResult(output=result, success=not is_error, error=result if is_error else None)


class WebSearchTool(BaseTool):
    """Search the web using Claude's built-in web search."""

    @property
    def name(self) -> str:
        return "web_search"

    @property
    def description(self) -> str:
        return (
            "Search the web for current information using Claude's built-in web search. "
            "Returns cited results. Use for real-time data, news, prices, documentation."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("query", "string", "Search query", required=True),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        query = kwargs.get("query", "")
        if not query:
            return ToolResult(output="", success=False, error="query required")
        try:
            from agentic_hub.core.cloud_client import get_cloud_client
            client = get_cloud_client("anthropic")
            if not client:
                return ToolResult(output="", success=False, error="Anthropic not configured")
            result = await client.web_search(query)
            return ToolResult(output=result, success=True)
        except Exception as e:
            return ToolResult(output="", success=False, error=f"Web search error: {e}")


class CodeExecTool(BaseTool):
    """Execute Python code in Anthropic's sandboxed environment."""

    @property
    def name(self) -> str:
        return "cloud_python"

    @property
    def description(self) -> str:
        return (
            "Execute Python code in Claude's sandboxed cloud environment. "
            "Has numpy, pandas, matplotlib. Use for data analysis, calculations, "
            "and generating charts. Results returned as text or images."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("code", "string", "Python code to execute", required=True),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        code = kwargs.get("code", "")
        if not code:
            return ToolResult(output="", success=False, error="code required")
        try:
            from agentic_hub.core.cloud_client import get_cloud_client
            client = get_cloud_client("anthropic")
            if not client:
                return ToolResult(output="", success=False, error="Anthropic not configured")
            # Use code execution tool via messages API
            resp = await client._client.messages.create(
                model="claude-sonnet-4-6-20250514",
                max_tokens=4096,
                tools=[{"type": "code_execution_20250522"}],
                messages=[{"role": "user", "content": f"Run this Python code and return the output:\n```python\n{code}\n```"}],
            )
            parts = []
            for block in resp.content:
                if block.type == "text":
                    parts.append(block.text)
                elif hasattr(block, "output"):
                    parts.append(str(block.output))
            return ToolResult(output="\n".join(parts) or "Code executed", success=True)
        except Exception as e:
            return ToolResult(output="", success=False, error=f"Code exec error: {e}")
