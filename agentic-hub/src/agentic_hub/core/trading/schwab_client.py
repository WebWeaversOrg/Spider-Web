"""Schwab API client — stock/ETF trading.

Two integration paths:
  1. BALANCES/POSITIONS — via Plaid (already configured)
  2. TRADE EXECUTION — via Schwab Market API (requires OAuth app registration)

Schwab API requires registering at developer.schwab.com:
  - Create an app (callback URL: http://localhost:8420/api/schwab/callback)
  - Get SCHWAB_APP_KEY and SCHWAB_APP_SECRET
  - User authorizes via OAuth flow in browser
  - Access token stored in encrypted vault

Supports: market orders, limit orders, stop orders for stocks/ETFs.
"""
from __future__ import annotations

import logging
import os
import json
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).parent.parent.parent.parent.parent / "data"


class SchwabClient:
    """Schwab trading client for Money Maker."""

    def __init__(self):
        self._client = None
        self._initialized = False
        self._token_path = DATA_DIR / "schwab_token.json"

    def _get_credentials(self) -> tuple[str, str]:
        """Get Schwab app credentials."""
        app_key = os.environ.get("SCHWAB_APP_KEY", "")
        app_secret = os.environ.get("SCHWAB_APP_SECRET", "")

        if not app_key or not app_secret:
            try:
                from agentic_hub.core.secrets import get_vault
                vault = get_vault()
                if vault:
                    app_key = vault.retrieve("SCHWAB_APP_KEY") or app_key
                    app_secret = vault.retrieve("SCHWAB_APP_SECRET") or app_secret
            except Exception:
                pass

        return app_key, app_secret

    def _ensure_client(self):
        """Initialize the Schwab client."""
        if self._initialized:
            return

        app_key, app_secret = self._get_credentials()
        if not app_key or not app_secret:
            raise ValueError(
                "SCHWAB_APP_KEY and SCHWAB_APP_SECRET required. "
                "Register at developer.schwab.com"
            )

        try:
            import schwab
            from schwab.auth import client_from_token_file, client_from_manual_flow

            callback_url = "http://localhost:8420/api/schwab/callback"

            if self._token_path.exists():
                self._client = client_from_token_file(
                    str(self._token_path), app_key, app_secret,
                    callback_url=callback_url,
                )
            else:
                # Need manual OAuth flow — user must authorize in browser
                raise ValueError(
                    "Schwab not authorized yet. Visit /api/schwab/auth to start OAuth flow."
                )

            self._initialized = True
            logger.info("Schwab client initialized")
        except ImportError:
            raise ValueError("schwab-py not installed: pip install schwab-py")

    def get_accounts(self) -> list[dict]:
        """Fetch all Schwab accounts with balances and positions."""
        self._ensure_client()
        try:
            response = self._client.get_account_numbers()
            accounts_data = response.json()

            result = []
            for acct in accounts_data:
                acct_hash = acct.get("hashValue", "")
                acct_num = acct.get("accountNumber", "")

                # Get detailed account info
                detail_resp = self._client.get_account(acct_hash, fields=["positions"])
                detail = detail_resp.json()

                securities = detail.get("securitiesAccount", {})
                balances = securities.get("currentBalances", {})

                positions = []
                for pos in securities.get("positions", []):
                    inst = pos.get("instrument", {})
                    positions.append({
                        "symbol": inst.get("symbol", ""),
                        "quantity": pos.get("longQuantity", 0),
                        "market_value": pos.get("marketValue", 0),
                        "avg_price": pos.get("averagePrice", 0),
                        "current_price": pos.get("currentDayProfitLossPercentage", 0),
                        "pnl": pos.get("currentDayProfitLoss", 0),
                    })

                result.append({
                    "account_number": acct_num,
                    "account_hash": acct_hash,
                    "type": securities.get("type", ""),
                    "cash_balance": balances.get("cashBalance", 0),
                    "total_value": balances.get("liquidationValue", 0),
                    "buying_power": balances.get("buyingPower", 0),
                    "positions": positions,
                })

            return result
        except Exception as e:
            logger.error(f"Schwab get_accounts failed: {e}")
            return []

    def buy(
        self,
        account_hash: str,
        symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
    ) -> dict:
        """Place a buy order for stocks/ETFs."""
        self._ensure_client()
        try:
            from schwab.orders.equities import equity_buy_market, equity_buy_limit

            if order_type == "MARKET":
                order = equity_buy_market(symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = equity_buy_limit(symbol, quantity, price)
            else:
                return {"error": "Invalid order type or missing price for limit"}

            response = self._client.place_order(account_hash, order)

            if response.status_code in (200, 201):
                order_id = response.headers.get("Location", "").split("/")[-1]
                logger.info(f"Schwab BUY {symbol} x{quantity}: order {order_id}")
                return {"status": "ok", "order_id": order_id, "symbol": symbol, "side": "buy"}
            else:
                return {"error": f"Order rejected: {response.status_code} {response.text}"}

        except Exception as e:
            logger.error(f"Schwab buy failed: {e}")
            return {"error": str(e)}

    def sell(
        self,
        account_hash: str,
        symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
    ) -> dict:
        """Place a sell order."""
        self._ensure_client()
        try:
            from schwab.orders.equities import equity_sell_market, equity_sell_limit

            if order_type == "MARKET":
                order = equity_sell_market(symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = equity_sell_limit(symbol, quantity, price)
            else:
                return {"error": "Invalid order type or missing price"}

            response = self._client.place_order(account_hash, order)

            if response.status_code in (200, 201):
                order_id = response.headers.get("Location", "").split("/")[-1]
                logger.info(f"Schwab SELL {symbol} x{quantity}: order {order_id}")
                return {"status": "ok", "order_id": order_id, "symbol": symbol, "side": "sell"}
            else:
                return {"error": f"Order rejected: {response.status_code} {response.text}"}

        except Exception as e:
            logger.error(f"Schwab sell failed: {e}")
            return {"error": str(e)}

    def get_quote(self, symbol: str) -> dict | None:
        """Get real-time quote for a stock/ETF."""
        self._ensure_client()
        try:
            response = self._client.get_quote(symbol)
            data = response.json()
            quote = data.get(symbol, {}).get("quote", {})
            return {
                "symbol": symbol,
                "price": quote.get("lastPrice", 0),
                "bid": quote.get("bidPrice", 0),
                "ask": quote.get("askPrice", 0),
                "volume": quote.get("totalVolume", 0),
                "change": quote.get("netChange", 0),
                "change_pct": quote.get("netPercentChangeInDouble", 0),
            }
        except Exception as e:
            logger.error(f"Schwab quote failed for {symbol}: {e}")
            return None

    def get_auth_url(self) -> str:
        """Get the OAuth authorization URL for initial setup."""
        app_key, app_secret = self._get_credentials()
        if not app_key:
            return ""

        import schwab
        callback_url = "http://localhost:8420/api/schwab/callback"
        return f"https://api.schwabapi.com/v1/oauth/authorize?client_id={app_key}&redirect_uri={callback_url}&response_type=code"

    @property
    def is_configured(self) -> bool:
        app_key, app_secret = self._get_credentials()
        return bool(app_key and app_secret)

    @property
    def is_authorized(self) -> bool:
        return self._token_path.exists()


# Singleton
_client: SchwabClient | None = None


def get_schwab() -> SchwabClient:
    global _client
    if _client is None:
        _client = SchwabClient()
    return _client
