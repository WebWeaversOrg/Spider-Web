"""Plaid tools for Money Maker — full financial data access.

Gives Money Maker direct access to:
  - Bank balances and account details
  - Transaction history and recurring streams
  - Investment holdings and trades
  - Identity verification
  - Risk scoring for money movement
"""
from __future__ import annotations

import json
import logging
from typing import Any

from agentic_hub.core.tools.base import BaseTool, ToolParameter, ToolResult

logger = logging.getLogger(__name__)


class PlaidAccountsTool(BaseTool):
    """View all linked bank accounts and real-time balances."""

    @property
    def name(self) -> str:
        return "bank_accounts"

    @property
    def description(self) -> str:
        return (
            "View all linked bank accounts with real-time balances. "
            "Shows checking, savings, brokerage, and credit card accounts "
            "from all connected institutions via Plaid."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return []

    async def execute(self, **kwargs: Any) -> ToolResult:
        try:
            from agentic_hub.core.plaid_client import get_plaid_manager
            mgr = get_plaid_manager()

            if not mgr.is_configured:
                return ToolResult(output="Plaid not configured. Set PLAID_CLIENT_ID and PLAID_SECRET.", success=False, error="Not configured")

            accounts = mgr.get_all_accounts_summary()
            if not accounts:
                return ToolResult(output="No linked accounts. User needs to connect via Plaid Link.", success=True)

            lines = ["LINKED ACCOUNTS:"]
            total = 0
            for a in accounts:
                bal = a.get("current", 0)
                total += bal
                avail = a.get("available")
                avail_str = f" (available: ${avail:,.2f})" if avail is not None else ""
                lines.append(f"  {a['name']} ({a['type']}): ${bal:,.2f}{avail_str}")

            lines.append(f"\nTOTAL: ${total:,.2f}")
            return ToolResult(output="\n".join(lines), success=True)

        except Exception as e:
            return ToolResult(output="", success=False, error=f"Bank accounts error: {e}")


class PlaidTransactionsTool(BaseTool):
    """Search and analyze transaction history."""

    @property
    def name(self) -> str:
        return "transactions"

    @property
    def description(self) -> str:
        return (
            "Get transaction history from linked bank accounts. "
            "Shows merchant, amount, date, and category. "
            "Can also show recurring transactions (subscriptions, bills, income)."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("days", "integer", "Number of days of history (default: 30, max: 730)"),
            ToolParameter("recurring", "boolean", "Show recurring transactions instead (subscriptions, bills)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        try:
            from agentic_hub.core.plaid_client import get_plaid_manager
            from agentic_hub.core.secrets import get_vault

            mgr = get_plaid_manager()
            vault = get_vault()
            if not vault:
                return ToolResult(output="", success=False, error="Vault not unlocked")

            days = int(kwargs.get("days", 30))
            recurring = kwargs.get("recurring", False)

            all_data = []
            for key in vault.list_keys():
                if not key.startswith("PLAID_ACCESS_"):
                    continue
                token = vault.retrieve(key)
                if not token:
                    continue

                try:
                    if recurring:
                        data = mgr.get_recurring_transactions(token)
                        lines = ["RECURRING INFLOWS (income):"]
                        for s in data.get("inflow", []):
                            lines.append(f"  ${s['amount']:,.2f} {s['frequency']} — {s['description']}")
                        lines.append("\nRECURRING OUTFLOWS (bills/subscriptions):")
                        for s in data.get("outflow", []):
                            lines.append(f"  ${s['amount']:,.2f} {s['frequency']} — {s['description']}")
                        return ToolResult(output="\n".join(lines), success=True)
                    else:
                        from datetime import date, timedelta
                        start = str(date.today() - timedelta(days=days))
                        end = str(date.today())
                        txns = mgr.get_transactions(token, start, end)
                        all_data.extend(txns)
                except Exception as e:
                    logger.warning(f"Transaction fetch failed for {key}: {e}")

            if not all_data:
                return ToolResult(output="No transactions found.", success=True)

            all_data.sort(key=lambda t: t["date"], reverse=True)
            lines = [f"TRANSACTIONS (last {days} days): {len(all_data)} total"]
            for t in all_data[:50]:
                sign = "-" if t["amount"] > 0 else "+"
                lines.append(f"  {t['date']} {sign}${abs(t['amount']):,.2f} {t['name']}")

            if len(all_data) > 50:
                lines.append(f"  ... and {len(all_data) - 50} more")

            return ToolResult(output="\n".join(lines), success=True)

        except Exception as e:
            return ToolResult(output="", success=False, error=f"Transactions error: {e}")


class PlaidInvestmentsTool(BaseTool):
    """View investment holdings and portfolio."""

    @property
    def name(self) -> str:
        return "investments"

    @property
    def description(self) -> str:
        return (
            "View investment holdings across all linked brokerage and retirement accounts. "
            "Shows ticker, quantity, price, value, and cost basis for each position."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("show_transactions", "boolean", "Also show recent investment transactions (buys/sells/dividends)"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        try:
            from agentic_hub.core.plaid_client import get_plaid_manager
            from agentic_hub.core.secrets import get_vault

            mgr = get_plaid_manager()
            vault = get_vault()
            if not vault:
                return ToolResult(output="", success=False, error="Vault not unlocked")

            show_txns = kwargs.get("show_transactions", False)
            all_holdings = []
            all_txns = []

            for key in vault.list_keys():
                if not key.startswith("PLAID_ACCESS_"):
                    continue
                token = vault.retrieve(key)
                if not token:
                    continue
                try:
                    holdings = mgr.get_holdings(token)
                    all_holdings.extend(holdings)
                    if show_txns:
                        txns = mgr.get_investment_transactions(token)
                        all_txns.extend(txns)
                except Exception as e:
                    logger.warning(f"Investment fetch failed for {key}: {e}")

            if not all_holdings:
                return ToolResult(output="No investment holdings found.", success=True)

            lines = [f"HOLDINGS: {len(all_holdings)} positions"]
            total_value = 0
            for h in sorted(all_holdings, key=lambda x: -x["value"]):
                total_value += h["value"]
                cost = f" (cost: ${h['cost_basis']:,.2f})" if h.get("cost_basis") else ""
                lines.append(
                    f"  {h['ticker'] or h['name']}: {h['quantity']:.4f} @ ${h['price']:,.2f} = ${h['value']:,.2f}{cost}"
                )
            lines.append(f"\nTOTAL PORTFOLIO: ${total_value:,.2f}")

            if all_txns:
                lines.append(f"\nRECENT TRANSACTIONS: {len(all_txns)}")
                for t in all_txns[:20]:
                    lines.append(f"  {t['date']} {t['type']} {t['ticker']} {t['quantity']} @ ${t['price']:,.2f}")

            return ToolResult(output="\n".join(lines), success=True)

        except Exception as e:
            return ToolResult(output="", success=False, error=f"Investments error: {e}")


class PlaidTransferTool(BaseTool):
    """Move money between accounts via ACH."""

    @property
    def name(self) -> str:
        return "transfer"

    @property
    def description(self) -> str:
        return (
            "Initiate an ACH transfer to move money between accounts. "
            "Requires account_id and amount. Goes through risk scoring before execution."
        )

    @property
    def parameters(self) -> list[ToolParameter]:
        return [
            ToolParameter("account_id", "string", "Plaid account ID to transfer from/to", required=True),
            ToolParameter("amount", "string", "Dollar amount (e.g. '100.00')", required=True),
            ToolParameter("type", "string", "Transfer type: debit (pull money) or credit (push money)"),
            ToolParameter("description", "string", "Transfer description"),
        ]

    async def execute(self, **kwargs: Any) -> ToolResult:
        try:
            from agentic_hub.core.plaid_client import get_plaid_manager
            from agentic_hub.core.secrets import get_vault

            mgr = get_plaid_manager()
            vault = get_vault()
            if not vault:
                return ToolResult(output="", success=False, error="Vault not unlocked")

            account_id = kwargs.get("account_id", "")
            amount = kwargs.get("amount", "")
            transfer_type = kwargs.get("type", "debit")
            description = kwargs.get("description", "spider.Web transfer")

            if not account_id or not amount:
                return ToolResult(output="", success=False, error="account_id and amount required")

            # Find the access token for this account
            for key in vault.list_keys():
                if not key.startswith("PLAID_ACCESS_"):
                    continue
                token = vault.retrieve(key)
                if not token:
                    continue

                accounts = mgr.get_accounts(token)
                if any(a["id"] == account_id for a in accounts):
                    result = mgr.create_transfer(
                        token, account_id, amount, transfer_type, description
                    )
                    return ToolResult(
                        output=json.dumps(result, indent=2),
                        success=result.get("status") == "ok",
                        error=result.get("message") if result.get("status") != "ok" else None,
                    )

            return ToolResult(output="", success=False, error=f"Account {account_id} not found in any linked institution")

        except Exception as e:
            return ToolResult(output="", success=False, error=f"Transfer error: {e}")
