"""Plaid integration — complete financial OS for Money Maker.

Products integrated:
  - Link: connect bank accounts
  - Auth: account/routing numbers
  - Transactions: sync, recurring, enrichment
  - Balance: real-time balance checks
  - Investments: holdings, securities, transactions
  - Assets: asset reports for underwriting
  - Income: bank income + payroll verification
  - Identity: verified name, email, phone, address
  - Transfer: ACH/RTP money movement
  - Signal: transaction risk scoring

Flow: Link → token exchange → access_token (stored in vault) → data access
"""
from __future__ import annotations

import logging
import os
from datetime import date, timedelta
from typing import Any

import plaid
from plaid.api import plaid_api
from plaid.model.country_code import CountryCode
from plaid.model.products import Products

logger = logging.getLogger(__name__)


def _get_plaid_client(environment: str = "sandbox") -> plaid_api.PlaidApi:
    """Create a Plaid API client."""
    client_id = os.environ.get("PLAID_CLIENT_ID", "")
    secret = os.environ.get("PLAID_SECRET", "")

    if not client_id or not secret:
        try:
            from agentic_hub.core.secrets import get_vault
            vault = get_vault()
            if vault:
                client_id = vault.retrieve("PLAID_CLIENT_ID") or client_id
                secret = vault.retrieve("PLAID_SECRET") or secret
        except Exception:
            pass

    if not client_id or not secret:
        raise ValueError("PLAID_CLIENT_ID and PLAID_SECRET required")

    env_map = {
        "sandbox": plaid.Environment.Sandbox,
        "development": plaid.Environment.Development,
        "production": plaid.Environment.Production,
    }

    configuration = plaid.Configuration(
        host=env_map.get(environment, plaid.Environment.Sandbox),
        api_key={"clientId": client_id, "secret": secret},
    )
    return plaid_api.PlaidApi(plaid.ApiClient(configuration))


class PlaidManager:
    """Complete Plaid integration for Money Maker."""

    def __init__(self, environment: str = "sandbox"):
        self._environment = environment
        self._client: plaid_api.PlaidApi | None = None

    def _get_client(self) -> plaid_api.PlaidApi:
        if self._client is None:
            self._client = _get_plaid_client(self._environment)
        return self._client

    # ── Link ───────────────────────────────────────────────────────

    def create_link_token(
        self, user_id: str = "spider.bob", products: list[str] | None = None
    ) -> str:
        """Create a Plaid Link token for the frontend widget."""
        from plaid.model.link_token_create_request import LinkTokenCreateRequest
        from plaid.model.link_token_create_request_user import LinkTokenCreateRequestUser

        if products is None:
            products = ["auth", "transactions", "investments", "liabilities", "identity"]

        request = LinkTokenCreateRequest(
            user=LinkTokenCreateRequestUser(client_user_id=user_id),
            client_name="spider.Web",
            products=[Products(p) for p in products],
            country_codes=[CountryCode("US")],
            language="en",
        )
        response = self._get_client().link_token_create(request)
        return response.link_token

    def exchange_public_token(self, public_token: str) -> dict:
        """Exchange public_token for access_token. Stores in vault."""
        from plaid.model.item_public_token_exchange_request import ItemPublicTokenExchangeRequest

        response = self._get_client().item_public_token_exchange(
            ItemPublicTokenExchangeRequest(public_token=public_token)
        )
        access_token = response.access_token
        item_id = response.item_id

        try:
            from agentic_hub.core.secrets import get_vault
            vault = get_vault()
            if vault:
                vault.store(f"PLAID_ACCESS_{item_id}", access_token)
                logger.info(f"Plaid access token stored: {item_id}")
        except Exception as e:
            logger.warning(f"Could not store token in vault: {e}")

        return {"access_token": access_token, "item_id": item_id}

    # ── Auth ───────────────────────────────────────────────────────

    def get_auth(self, access_token: str) -> list[dict]:
        """Get account and routing numbers for ACH transfers."""
        from plaid.model.auth_get_request import AuthGetRequest

        response = self._get_client().auth_get(AuthGetRequest(access_token=access_token))
        accounts = []
        numbers = response.numbers

        for acct in response.accounts:
            acct_data = {
                "id": acct.account_id,
                "name": acct.name,
                "type": str(acct.type),
                "subtype": str(acct.subtype) if acct.subtype else "",
                "balance": float(acct.balances.current or 0),
            }
            # Find matching ACH numbers
            for ach in (numbers.ach or []):
                if ach.account_id == acct.account_id:
                    acct_data["routing"] = ach.routing
                    acct_data["account_number"] = ach.account
                    acct_data["wire_routing"] = getattr(ach, "wire_routing", "")
            accounts.append(acct_data)

        return accounts

    # ── Accounts & Balance ─────────────────────────────────────────

    def get_accounts(self, access_token: str) -> list[dict]:
        """Fetch all accounts linked to an access_token."""
        from plaid.model.accounts_get_request import AccountsGetRequest

        response = self._get_client().accounts_get(AccountsGetRequest(access_token=access_token))
        return [
            {
                "id": a.account_id,
                "name": a.name,
                "official_name": a.official_name or a.name,
                "type": str(a.type),
                "subtype": str(a.subtype) if a.subtype else "",
                "balance_current": float(a.balances.current or 0),
                "balance_available": float(a.balances.available or 0) if a.balances.available else None,
                "currency": a.balances.iso_currency_code or "USD",
                "mask": a.mask or "",
            }
            for a in response.accounts
        ]

    def get_balances(self, access_token: str) -> list[dict]:
        """Fetch real-time balances."""
        from plaid.model.accounts_balance_get_request import AccountsBalanceGetRequest

        response = self._get_client().accounts_balance_get(
            AccountsBalanceGetRequest(access_token=access_token)
        )
        return [
            {
                "id": a.account_id,
                "name": a.name,
                "type": str(a.type),
                "current": float(a.balances.current or 0),
                "available": float(a.balances.available or 0) if a.balances.available else None,
                "currency": a.balances.iso_currency_code or "USD",
            }
            for a in response.accounts
        ]

    # ── Transactions ───────────────────────────────────────────────

    def sync_transactions(self, access_token: str, cursor: str = "") -> dict:
        """Sync transactions using cursor-based pagination.

        Returns: {"added": [...], "modified": [...], "removed": [...], "cursor": "...", "has_more": bool}
        """
        from plaid.model.transactions_sync_request import TransactionsSyncRequest

        request = TransactionsSyncRequest(access_token=access_token)
        if cursor:
            request.cursor = cursor

        response = self._get_client().transactions_sync(request)

        return {
            "added": [self._format_transaction(t) for t in (response.added or [])],
            "modified": [self._format_transaction(t) for t in (response.modified or [])],
            "removed": [{"id": t.transaction_id} for t in (response.removed or [])],
            "cursor": response.next_cursor,
            "has_more": response.has_more,
        }

    def get_transactions(
        self, access_token: str, start_date: str = "", end_date: str = "", count: int = 100
    ) -> list[dict]:
        """Get transactions for a date range."""
        from plaid.model.transactions_get_request import TransactionsGetRequest
        from plaid.model.transactions_get_request_options import TransactionsGetRequestOptions

        if not start_date:
            start_date = str(date.today() - timedelta(days=90))
        if not end_date:
            end_date = str(date.today())

        response = self._get_client().transactions_get(
            TransactionsGetRequest(
                access_token=access_token,
                start_date=date.fromisoformat(start_date),
                end_date=date.fromisoformat(end_date),
                options=TransactionsGetRequestOptions(count=count),
            )
        )
        return [self._format_transaction(t) for t in response.transactions]

    def get_recurring_transactions(self, access_token: str) -> dict:
        """Get recurring transaction streams (subscriptions, bills, income)."""
        from plaid.model.transactions_recurring_get_request import TransactionsRecurringGetRequest

        response = self._get_client().transactions_recurring_get(
            TransactionsRecurringGetRequest(access_token=access_token)
        )
        return {
            "inflow": [
                {
                    "description": s.description,
                    "amount": float(s.average_amount.amount) if s.average_amount else 0,
                    "frequency": str(s.frequency) if s.frequency else "",
                    "category": s.personal_finance_category.primary if s.personal_finance_category else "",
                }
                for s in (response.inflow_streams or [])
            ],
            "outflow": [
                {
                    "description": s.description,
                    "amount": float(s.average_amount.amount) if s.average_amount else 0,
                    "frequency": str(s.frequency) if s.frequency else "",
                    "category": s.personal_finance_category.primary if s.personal_finance_category else "",
                }
                for s in (response.outflow_streams or [])
            ],
        }

    @staticmethod
    def _format_transaction(t) -> dict:
        return {
            "id": t.transaction_id,
            "name": t.name or t.merchant_name or "Unknown",
            "merchant": t.merchant_name or "",
            "amount": float(t.amount),
            "date": str(t.date),
            "category": list(t.category or []),
            "pending": t.pending,
            "account_id": t.account_id,
            "payment_channel": str(t.payment_channel) if t.payment_channel else "",
        }

    # ── Investments ────────────────────────────────────────────────

    def get_holdings(self, access_token: str) -> list[dict]:
        """Get current investment holdings."""
        from plaid.model.investments_holdings_get_request import InvestmentsHoldingsGetRequest

        response = self._get_client().investments_holdings_get(
            InvestmentsHoldingsGetRequest(access_token=access_token)
        )

        # Build security lookup
        securities = {s.security_id: s for s in (response.securities or [])}

        holdings = []
        for h in (response.holdings or []):
            sec = securities.get(h.security_id)
            holdings.append({
                "account_id": h.account_id,
                "security_id": h.security_id,
                "ticker": sec.ticker_symbol if sec else "",
                "name": sec.name if sec else "",
                "quantity": float(h.quantity),
                "price": float(h.institution_price),
                "value": float(h.institution_value),
                "cost_basis": float(h.cost_basis) if h.cost_basis else None,
                "type": str(sec.type) if sec else "",
            })
        return holdings

    def get_investment_transactions(
        self, access_token: str, start_date: str = "", end_date: str = ""
    ) -> list[dict]:
        """Get investment transactions (buys, sells, dividends)."""
        from plaid.model.investments_transactions_get_request import InvestmentsTransactionsGetRequest

        if not start_date:
            start_date = str(date.today() - timedelta(days=90))
        if not end_date:
            end_date = str(date.today())

        response = self._get_client().investments_transactions_get(
            InvestmentsTransactionsGetRequest(
                access_token=access_token,
                start_date=date.fromisoformat(start_date),
                end_date=date.fromisoformat(end_date),
            )
        )

        securities = {s.security_id: s for s in (response.securities or [])}

        return [
            {
                "id": t.investment_transaction_id,
                "type": str(t.type),
                "subtype": str(t.subtype) if t.subtype else "",
                "ticker": securities.get(t.security_id, type("", (), {"ticker_symbol": ""})()).ticker_symbol or "",
                "name": t.name,
                "quantity": float(t.quantity),
                "price": float(t.price),
                "amount": float(t.amount),
                "date": str(t.date),
            }
            for t in (response.investment_transactions or [])
        ]

    # ── Identity ───────────────────────────────────────────────────

    def get_identity(self, access_token: str) -> list[dict]:
        """Get verified identity data (name, email, phone, address)."""
        from plaid.model.identity_get_request import IdentityGetRequest

        response = self._get_client().identity_get(
            IdentityGetRequest(access_token=access_token)
        )
        identities = []
        for acct in (response.accounts or []):
            for owner in (acct.owners or []):
                identities.append({
                    "account_id": acct.account_id,
                    "names": [n for n in (owner.names or [])],
                    "emails": [
                        {"data": e.data, "primary": e.primary, "type": str(e.type)}
                        for e in (owner.emails or [])
                    ],
                    "phones": [
                        {"data": p.data, "primary": p.primary, "type": str(p.type)}
                        for p in (owner.phone_numbers or [])
                    ],
                    "addresses": [
                        {
                            "street": a.data.street or "",
                            "city": a.data.city or "",
                            "region": a.data.region or "",
                            "postal_code": a.data.postal_code or "",
                            "country": a.data.country or "",
                            "primary": a.primary,
                        }
                        for a in (owner.addresses or [])
                    ],
                })
        return identities

    # ── Assets ─────────────────────────────────────────────────────

    def create_asset_report(self, access_tokens: list[str], days: int = 90) -> dict:
        """Create an asset report for underwriting."""
        from plaid.model.asset_report_create_request import AssetReportCreateRequest

        response = self._get_client().asset_report_create(
            AssetReportCreateRequest(
                access_tokens=access_tokens,
                days_requested=days,
            )
        )
        return {
            "asset_report_token": response.asset_report_token,
            "asset_report_id": response.asset_report_id,
        }

    def get_asset_report(self, asset_report_token: str) -> dict:
        """Retrieve a completed asset report."""
        from plaid.model.asset_report_get_request import AssetReportGetRequest

        response = self._get_client().asset_report_get(
            AssetReportGetRequest(asset_report_token=asset_report_token)
        )
        report = response.report
        return {
            "report_id": report.asset_report_id,
            "generated": str(report.date_generated),
            "days_requested": report.days_requested,
            "items": [
                {
                    "institution": item.institution_name,
                    "accounts": [
                        {
                            "name": a.name,
                            "type": str(a.type),
                            "current": float(a.balances.current or 0),
                            "available": float(a.balances.available or 0) if a.balances.available else None,
                            "days_available": a.days_available,
                            "transactions": len(a.transactions or []),
                        }
                        for a in (item.accounts or [])
                    ],
                }
                for item in (report.items or [])
            ],
        }

    # ── Income ─────────────────────────────────────────────────────

    def get_bank_income(self, access_token: str) -> dict:
        """Get bank income analysis from transaction data."""
        # Note: Bank Income requires specific product enablement
        # This uses the credit/bank_income endpoint
        try:
            from plaid.model.credit_bank_income_get_request import CreditBankIncomeGetRequest
            response = self._get_client().credit_bank_income_get(
                CreditBankIncomeGetRequest(user_token=access_token)
            )
            # Parse income data
            return {"status": "ok", "data": str(response)}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # ── Signal (Risk Scoring) ──────────────────────────────────────

    def evaluate_signal(self, access_token: str, account_id: str, amount: float) -> dict:
        """Evaluate ACH return risk for a transaction."""
        try:
            from plaid.model.signal_evaluate_request import SignalEvaluateRequest

            response = self._get_client().signal_evaluate(
                SignalEvaluateRequest(
                    access_token=access_token,
                    account_id=account_id,
                    client_transaction_id=f"spider_{int(__import__('time').time())}",
                    amount=amount,
                )
            )
            scores = response.scores
            return {
                "overall_score": scores.customer_initiated_return_risk.score if scores.customer_initiated_return_risk else None,
                "bank_return_score": scores.bank_initiated_return_risk.score if scores.bank_initiated_return_risk else None,
                "risk_tier": scores.customer_initiated_return_risk.risk_tier if scores.customer_initiated_return_risk else "",
            }
        except Exception as e:
            return {"error": str(e)}

    # ── Liabilities ────────────────────────────────────────────────

    def get_liabilities(self, access_token: str) -> dict:
        """Get credit card and loan liabilities."""
        from plaid.model.liabilities_get_request import LiabilitiesGetRequest

        response = self._get_client().liabilities_get(
            LiabilitiesGetRequest(access_token=access_token)
        )
        liabilities = response.liabilities
        return {
            "credit": [
                {
                    "account_id": c.account_id,
                    "last_payment": float(c.last_payment_amount) if c.last_payment_amount else 0,
                    "last_statement_balance": float(c.last_statement_balance) if c.last_statement_balance else 0,
                    "minimum_payment": float(c.minimum_payment_amount) if c.minimum_payment_amount else 0,
                    "apr": [{"pct": float(a.apr_percentage), "type": str(a.apr_type)} for a in (c.aprs or [])],
                }
                for c in (liabilities.credit or [])
            ],
            "student": [
                {
                    "account_id": s.account_id,
                    "loan_name": s.loan_name,
                    "outstanding": float(s.outstanding_interest_amount or 0),
                    "payment_amount": float(s.expected_payoff_date or 0) if isinstance(s.expected_payoff_date, (int, float)) else 0,
                }
                for s in (liabilities.student or [])
            ],
        }

    # ── Transfer (ACH Money Movement) ──────────────────────────────

    def create_transfer(
        self,
        access_token: str,
        account_id: str,
        amount: str,
        transfer_type: str = "debit",
        description: str = "spider.Web transfer",
    ) -> dict:
        """Create an ACH transfer. Requires Transfer product approval."""
        try:
            from plaid.model.transfer_create_request import TransferCreateRequest
            from plaid.model.transfer_type import TransferType
            from plaid.model.transfer_network import TransferNetwork
            from plaid.model.ach_class import ACHClass
            from plaid.model.transfer_authorization_create_request import TransferAuthorizationCreateRequest

            client = self._get_client()

            # Step 1: Authorize
            auth_response = client.transfer_authorization_create(
                TransferAuthorizationCreateRequest(
                    access_token=access_token,
                    account_id=account_id,
                    type=TransferType(transfer_type),
                    network=TransferNetwork("ach"),
                    amount=amount,
                    ach_class=ACHClass("ppd"),
                    user={"legal_name": "spider.BOB"},
                )
            )

            authorization = auth_response.authorization
            if authorization.decision != "approved":
                return {
                    "status": "rejected",
                    "reason": str(authorization.decision_rationale),
                }

            # Step 2: Create transfer
            transfer_response = client.transfer_create(
                TransferCreateRequest(
                    access_token=access_token,
                    account_id=account_id,
                    authorization_id=authorization.authorization_id,
                    description=description,
                )
            )

            transfer = transfer_response.transfer
            return {
                "status": "ok",
                "transfer_id": transfer.id,
                "amount": transfer.amount,
                "type": str(transfer.type),
                "network": str(transfer.network),
                "created": str(transfer.created),
            }
        except Exception as e:
            return {"status": "error", "message": str(e)}

    # ── Item Management ────────────────────────────────────────────

    def get_item(self, access_token: str) -> dict:
        """Get info about a linked institution."""
        from plaid.model.item_get_request import ItemGetRequest

        response = self._get_client().item_get(ItemGetRequest(access_token=access_token))
        item = response.item
        return {
            "item_id": item.item_id,
            "institution_id": item.institution_id,
            "products": [str(p) for p in (item.products or [])],
            "consented_products": [str(p) for p in (item.consented_products or [])],
            "consent_expiration": str(item.consent_expiration_time) if item.consent_expiration_time else None,
            "update_type": str(item.update_type) if item.update_type else "",
        }

    def remove_item(self, access_token: str) -> bool:
        """Remove a linked institution."""
        from plaid.model.item_remove_request import ItemRemoveRequest
        try:
            self._get_client().item_remove(ItemRemoveRequest(access_token=access_token))
            return True
        except Exception:
            return False

    # ── Helpers ─────────────────────────────────────────────────────

    def get_all_stored_tokens(self) -> list[str]:
        """Get all stored Plaid access tokens from the vault."""
        try:
            from agentic_hub.core.secrets import get_vault
            vault = get_vault()
            if vault:
                return [k for k in vault.list_keys() if k.startswith("PLAID_ACCESS_")]
        except Exception:
            pass
        return []

    def get_all_accounts_summary(self) -> list[dict]:
        """Get balances from ALL linked institutions."""
        all_accounts = []
        for token_key in self.get_all_stored_tokens():
            try:
                from agentic_hub.core.secrets import get_vault
                token = get_vault().retrieve(token_key)
                if token:
                    accounts = self.get_balances(token)
                    all_accounts.extend(accounts)
            except Exception as e:
                logger.warning(f"Failed to fetch {token_key}: {e}")
        return all_accounts

    @property
    def is_configured(self) -> bool:
        client_id = os.environ.get("PLAID_CLIENT_ID", "")
        secret = os.environ.get("PLAID_SECRET", "")
        return bool(client_id and secret)


# Singleton
_manager: PlaidManager | None = None


def get_plaid_manager(environment: str = "sandbox") -> PlaidManager:
    global _manager
    if _manager is None:
        _manager = PlaidManager(environment)
    return _manager
