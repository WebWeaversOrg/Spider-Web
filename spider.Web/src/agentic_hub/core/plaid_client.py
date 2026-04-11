"""Plaid integration — connect real bank accounts to The Vault.

Flow:
  1. User clicks "Connect Bank" → backend creates link_token
  2. Frontend opens Plaid Link widget with link_token
  3. User authenticates with their bank through Plaid's secure UI
  4. Plaid returns public_token → backend exchanges for access_token
  5. access_token stored encrypted in the vault (Phase 1)
  6. Backend fetches accounts + balances via Plaid API
  7. The Vault dashboard shows real data

Requires: PLAID_CLIENT_ID, PLAID_SECRET in .env or encrypted vault.
Uses Plaid sandbox for testing, production for real banks.
"""
from __future__ import annotations

import logging
from typing import Any

import plaid
from plaid.api import plaid_api
from plaid.model.link_token_create_request import LinkTokenCreateRequest
from plaid.model.link_token_create_request_user import LinkTokenCreateRequestUser
from plaid.model.item_public_token_exchange_request import ItemPublicTokenExchangeRequest
from plaid.model.accounts_balance_get_request import AccountsBalanceGetRequest
from plaid.model.accounts_get_request import AccountsGetRequest
from plaid.model.transactions_get_request import TransactionsGetRequest
from plaid.model.transactions_get_request_options import TransactionsGetRequestOptions
from plaid.model.country_code import CountryCode
from plaid.model.products import Products

logger = logging.getLogger(__name__)


def _get_plaid_client(environment: str = "sandbox") -> plaid_api.PlaidApi:
    """Create a Plaid API client.

    Environment: 'sandbox' for testing, 'production' for real banks.
    Credentials from vault or .env.
    """
    import os

    client_id = os.environ.get("PLAID_CLIENT_ID", "")
    secret = os.environ.get("PLAID_SECRET", "")

    # Try encrypted vault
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
        raise ValueError("PLAID_CLIENT_ID and PLAID_SECRET required. Set in .env or encrypted vault.")

    env_map = {
        "sandbox": plaid.Environment.Sandbox,
        "development": plaid.Environment.Development,
        "production": plaid.Environment.Production,
    }

    configuration = plaid.Configuration(
        host=env_map.get(environment, plaid.Environment.Sandbox),
        api_key={
            "clientId": client_id,
            "secret": secret,
        },
    )
    api_client = plaid.ApiClient(configuration)
    return plaid_api.PlaidApi(api_client)


class PlaidManager:
    """Manages Plaid connections for The Vault."""

    def __init__(self, environment: str = "sandbox"):
        self._environment = environment
        self._client: plaid_api.PlaidApi | None = None

    def _get_client(self) -> plaid_api.PlaidApi:
        if self._client is None:
            self._client = _get_plaid_client(self._environment)
        return self._client

    def create_link_token(self, user_id: str = "spider.bob") -> str:
        """Create a Plaid Link token for the frontend widget.

        Returns the link_token string to initialize Plaid Link.
        """
        client = self._get_client()

        request = LinkTokenCreateRequest(
            user=LinkTokenCreateRequestUser(client_user_id=user_id),
            client_name="spider.Web",
            products=[Products("auth"), Products("transactions")],
            country_codes=[CountryCode("US")],
            language="en",
        )

        response = client.link_token_create(request)
        return response.link_token

    def exchange_public_token(self, public_token: str) -> dict:
        """Exchange a public_token from Plaid Link for an access_token.

        Stores the access_token in the encrypted vault.
        Returns: {"access_token": "...", "item_id": "..."}
        """
        client = self._get_client()

        request = ItemPublicTokenExchangeRequest(public_token=public_token)
        response = client.item_public_token_exchange(request)

        access_token = response.access_token
        item_id = response.item_id

        # Store in encrypted vault
        try:
            from agentic_hub.core.secrets import get_vault
            vault = get_vault()
            if vault:
                vault.store(f"PLAID_ACCESS_{item_id}", access_token)
                logger.info(f"Plaid access token stored for item {item_id}")
        except Exception as e:
            logger.warning(f"Could not store Plaid token in vault: {e}")

        return {"access_token": access_token, "item_id": item_id}

    def get_accounts(self, access_token: str) -> list[dict]:
        """Fetch all accounts linked to an access_token."""
        client = self._get_client()

        request = AccountsGetRequest(access_token=access_token)
        response = client.accounts_get(request)

        accounts = []
        for acct in response.accounts:
            accounts.append({
                "id": acct.account_id,
                "name": acct.name,
                "official_name": acct.official_name or acct.name,
                "type": acct.type.value if hasattr(acct.type, 'value') else str(acct.type),
                "subtype": acct.subtype.value if acct.subtype and hasattr(acct.subtype, 'value') else str(acct.subtype or ""),
                "balance_current": float(acct.balances.current or 0),
                "balance_available": float(acct.balances.available or 0) if acct.balances.available else None,
                "currency": acct.balances.iso_currency_code or "USD",
                "mask": acct.mask or "",
            })

        return accounts

    def get_balances(self, access_token: str) -> list[dict]:
        """Fetch current balances for all accounts."""
        client = self._get_client()

        request = AccountsBalanceGetRequest(access_token=access_token)
        response = client.accounts_balance_get(request)

        balances = []
        for acct in response.accounts:
            balances.append({
                "id": acct.account_id,
                "name": acct.name,
                "type": acct.type.value if hasattr(acct.type, 'value') else str(acct.type),
                "current": float(acct.balances.current or 0),
                "available": float(acct.balances.available or 0) if acct.balances.available else None,
                "currency": acct.balances.iso_currency_code or "USD",
            })

        return balances

    def get_transactions(
        self, access_token: str, start_date: str, end_date: str, count: int = 50
    ) -> list[dict]:
        """Fetch recent transactions."""
        client = self._get_client()
        from datetime import date

        request = TransactionsGetRequest(
            access_token=access_token,
            start_date=date.fromisoformat(start_date),
            end_date=date.fromisoformat(end_date),
            options=TransactionsGetRequestOptions(count=count),
        )
        response = client.transactions_get(request)

        txns = []
        for t in response.transactions:
            txns.append({
                "id": t.transaction_id,
                "name": t.name or t.merchant_name or "Unknown",
                "amount": float(t.amount),
                "date": str(t.date),
                "category": t.category or [],
                "pending": t.pending,
                "account_id": t.account_id,
            })

        return txns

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


# Singleton
_manager: PlaidManager | None = None


def get_plaid_manager(environment: str = "sandbox") -> PlaidManager:
    global _manager
    if _manager is None:
        _manager = PlaidManager(environment)
    return _manager
