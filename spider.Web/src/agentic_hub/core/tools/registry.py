"""Tool registry — central catalog of all tools with per-agent permissions."""
from __future__ import annotations

import logging
from typing import Any

from agentic_hub.core.tools.base import BaseTool

logger = logging.getLogger(__name__)


class ToolRegistry:
    """Singleton registry of tools available to agents.

    Tools are registered with optional agent restrictions. If no agents specified,
    the tool is available to all agents. Agent permissions can also be loaded from
    models.yaml via configure_from_yaml().
    """

    def __init__(self):
        self._tools: dict[str, BaseTool] = {}
        # agent_name -> set of allowed tool names. Empty set = no tools.
        # If agent not in this dict, they get ALL registered tools (default open).
        self._agent_permissions: dict[str, set[str]] = {}

    def register(self, tool: BaseTool, agents: list[str] | None = None) -> None:
        """Register a tool. Optionally restrict to specific agents."""
        self._tools[tool.name] = tool
        logger.info(f"Tool registered: {tool.name}")
        if agents:
            for agent in agents:
                if agent not in self._agent_permissions:
                    self._agent_permissions[agent] = set()
                self._agent_permissions[agent].add(tool.name)

    def get_tool(self, name: str) -> BaseTool | None:
        """Get a tool by name."""
        return self._tools.get(name)

    def get_all_tools(self) -> list[BaseTool]:
        """Get all registered tools."""
        return list(self._tools.values())

    def get_tools_for_agent(
        self, agent_name: str, rbac_allowed: set[str] | None = None
    ) -> list[BaseTool]:
        """Get tools available to a specific agent, respecting permissions.

        Args:
            agent_name: The agent requesting tools.
            rbac_allowed: Optional set of tool names allowed by RBAC.
                          None means no RBAC restriction (admin role).
        """
        if agent_name in self._agent_permissions:
            allowed = self._agent_permissions[agent_name]
            tools = [t for name, t in self._tools.items() if name in allowed]
        else:
            # Agent not in permissions dict = gets all tools
            tools = list(self._tools.values())

        # Apply RBAC filter if present
        if rbac_allowed is not None:
            tools = [t for t in tools if t.name in rbac_allowed]
        return tools

    def get_schemas_for_agent(self, agent_name: str, provider: str = "openai") -> list[dict]:
        """Get JSON schemas for all tools available to an agent.

        Args:
            agent_name: The agent requesting tools.
            provider: 'openai' (default, also works for Ollama/xAI/DeepSeek)
                      or 'anthropic' (Anthropic's tool_use format).
        """
        tools = self.get_tools_for_agent(agent_name)
        if provider == "anthropic":
            return [t.to_anthropic_schema() for t in tools]
        return [t.to_json_schema() for t in tools]

    def configure_from_yaml(self, config: dict) -> None:
        """Load agent→tool permissions from models.yaml config.

        Expected format in models.yaml:
            agents:
              scholar:
                tools: [rag_search, read_file, web_fetch]
              automator:
                tools: [shell, read_file, write_file, list_dir]
        """
        agents_cfg = config.get("agents", {})
        for agent_name, agent_cfg in agents_cfg.items():
            tool_list = agent_cfg.get("tools")
            if tool_list is not None:
                self._agent_permissions[agent_name] = set(tool_list)
                logger.info(f"Agent {agent_name} tools: {tool_list}")

    def __len__(self) -> int:
        return len(self._tools)

    def __repr__(self) -> str:
        return f"<ToolRegistry: {len(self._tools)} tools>"


# --- Singleton ---
_registry: ToolRegistry | None = None


def get_registry() -> ToolRegistry:
    """Get or create the global tool registry."""
    global _registry
    if _registry is None:
        _registry = ToolRegistry()
        _register_builtins(_registry)
    return _registry


def _register_builtins(registry: ToolRegistry) -> None:
    """Register all built-in tools."""
    from agentic_hub.core.tools.builtin import (
        ShellTool, ReadFileTool, WriteFileTool, ListDirectoryTool,
        WebFetchTool, RAGSearchTool, PythonEvalTool, EntitySearchTool,
        EditFileTool, GlobTool, GrepTool, GitTool,
        WebSearchTool, CodeExecTool,
        VisionTool, PDFTool, ThinkDeepTool, StructuredOutputTool,
        ImageGenTool, TTSTool, TranscribeTool, ModerateTool,
        EmbedTool, XSearchTool, CodeFillTool, DBSearchTool, LeaderboardTool,
        HFSearchModelsTool, HFSummarizeTool, HFTranslateTool,
        HFClassifyTool, HFNERTool, HFQATool,
        BatchJobTool, FileManagerTool, FineTuneTool, VectorStoreTool,
        ModelManagerTool, TokenCountTool, ImageEditTool, VideoGenTool,
        ComputerUseTool, FuzzySearchTool, CacheTool, BalanceCheckTool,
        OracleGuardrailsTool, RerankTool, PhoneNotifyTool,
    )
    # Tools + their default agent permissions
    registry.register(ShellTool(), agents=["automator", "code_team"])
    registry.register(ReadFileTool(), agents=["scholar", "automator", "oracle", "code_team"])
    registry.register(WriteFileTool(), agents=["automator", "code_team"])
    registry.register(ListDirectoryTool(), agents=["scholar", "automator", "oracle", "code_team"])
    registry.register(WebFetchTool(), agents=["scholar", "oracle"])
    registry.register(RAGSearchTool(), agents=["scholar", "automator", "oracle", "code_team"])
    registry.register(PythonEvalTool(), agents=["code_team"])
    registry.register(EntitySearchTool(), agents=["scholar", "oracle", "automator", "code_team"])

    # Dev tools — the Claude Code replacements
    registry.register(EditFileTool(), agents=["automator", "code_team"])
    registry.register(GlobTool(), agents=["scholar", "automator", "oracle", "code_team"])
    registry.register(GrepTool(), agents=["scholar", "automator", "oracle", "code_team"])
    registry.register(GitTool(), agents=["automator", "code_team"])
    registry.register(WebSearchTool(), agents=["scholar", "oracle", "money_maker"])
    registry.register(CodeExecTool(), agents=["scholar", "code_team"])

    # Cloud-powered tools — wrap 261 cloud client methods as LLM-callable tools
    try:
        registry.register(VisionTool(), agents=["scholar", "oracle", "code_team"])
        registry.register(PDFTool(), agents=["scholar", "oracle"])
        registry.register(ThinkDeepTool(), agents=["scholar", "oracle", "code_team"])
        registry.register(StructuredOutputTool(), agents=["scholar", "oracle", "code_team", "automator"])
        registry.register(ImageGenTool(), agents=["scholar", "oracle"])
        registry.register(TTSTool(), agents=["oracle", "scholar"])
        registry.register(TranscribeTool(), agents=["scholar", "oracle"])
        registry.register(ModerateTool(), agents=["oracle", "automator"])
        registry.register(EmbedTool(), agents=["scholar", "code_team"])
        registry.register(XSearchTool(), agents=["scholar", "oracle", "money_maker"])
        registry.register(CodeFillTool(), agents=["code_team"])
        registry.register(DBSearchTool(), agents=["scholar", "oracle", "automator", "code_team"])
        registry.register(LeaderboardTool(), agents=["oracle", "scholar"])
    except Exception as e:
        logger.warning(f"Cloud tools registration failed (non-fatal): {e}")

    # Hugging Face Hub tools — 900K+ models, free inference
    try:
        registry.register(HFSearchModelsTool(), agents=["scholar", "oracle", "code_team", "automator"])
        registry.register(HFSummarizeTool(), agents=["scholar", "oracle"])
        registry.register(HFTranslateTool(), agents=["scholar", "oracle"])
        registry.register(HFClassifyTool(), agents=["scholar", "oracle", "automator"])
        registry.register(HFNERTool(), agents=["scholar", "oracle"])
        registry.register(HFQATool(), agents=["scholar", "oracle", "code_team"])
    except Exception as e:
        logger.warning(f"HF tools registration failed (non-fatal): {e}")

    # Admin / management tools — batch, files, fine-tuning, vector stores, models
    try:
        registry.register(BatchJobTool(), agents=["automator", "code_team"])
        registry.register(FileManagerTool(), agents=["scholar", "automator", "code_team"])
        registry.register(FineTuneTool(), agents=["code_team"])
        registry.register(VectorStoreTool(), agents=["scholar", "code_team"])
        registry.register(ModelManagerTool(), agents=["automator", "oracle", "scholar", "code_team"])
        registry.register(TokenCountTool(), agents=["scholar", "oracle", "code_team"])
        registry.register(ImageEditTool(), agents=["scholar", "oracle"])
        registry.register(VideoGenTool(), agents=["scholar", "oracle"])
        registry.register(ComputerUseTool(), agents=["automator"])
        registry.register(FuzzySearchTool(), agents=["scholar", "oracle", "automator", "code_team"])
        registry.register(CacheTool(), agents=["automator", "code_team"])
        registry.register(BalanceCheckTool(), agents=["oracle", "automator"])
    except Exception as e:
        logger.warning(f"Admin tools registration failed (non-fatal): {e}")

    # iPhone / Apple Shortcuts — phone notifications
    try:
        registry.register(PhoneNotifyTool(), agents=["automator", "money_maker", "oracle"])
    except Exception as e:
        logger.warning(f"Phone notify registration failed (non-fatal): {e}")

    # Oracle Cloud AI tools — guardrails, reranking
    try:
        registry.register(OracleGuardrailsTool(), agents=["automator", "oracle"])
        registry.register(RerankTool(), agents=["scholar", "code_team"])
    except Exception as e:
        logger.warning(f"Oracle tools registration failed (non-fatal): {e}")

    # Trading tools — Money Maker only (trade, portfolio access restricted)
    try:
        from agentic_hub.core.trading.tools import TradeTool, QuoteTool, PortfolioTool, RiskStatusTool, HustleTool, StrategyTool, EarnTool
        from agentic_hub.core.trading.plaid_tools import PlaidAccountsTool, PlaidTransactionsTool, PlaidInvestmentsTool, PlaidTransferTool
        registry.register(TradeTool(), agents=["money_maker"])
        registry.register(QuoteTool(), agents=["money_maker", "scholar", "oracle"])
        registry.register(PortfolioTool(), agents=["money_maker"])
        registry.register(RiskStatusTool(), agents=["money_maker"])
        registry.register(HustleTool(), agents=["money_maker"])
        registry.register(StrategyTool(), agents=["money_maker"])
        registry.register(EarnTool(), agents=["money_maker"])
        registry.register(PlaidAccountsTool(), agents=["money_maker"])
        registry.register(PlaidTransactionsTool(), agents=["money_maker"])
        registry.register(PlaidInvestmentsTool(), agents=["money_maker"])
        registry.register(PlaidTransferTool(), agents=["money_maker"])
    except Exception:
        pass  # Trading dependencies optional

    # Load YAML overrides if available
    try:
        from agentic_hub.config import load_models_config
        config = load_models_config()
        registry.configure_from_yaml(config)
    except Exception:
        pass  # Use defaults if config unavailable
