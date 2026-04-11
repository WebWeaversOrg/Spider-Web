"""Coinbase Advanced Trade API client — real crypto trading.

Handles:
  - Account balances and portfolio sync
  - Market and limit orders (buy/sell)
  - Position tracking
  - Price data

Requires: COINBASE_API_KEY, COINBASE_API_SECRET in .env or vault.
"""
from __future__ import annotations

import logging
import os
from typing import Any

logger = logging.getLogger(__name__)


class CoinbaseClient:
    """Coinbase Advanced Trade API wrapper for Money Maker."""

    def __init__(self):
        self._client = None
        self._initialized = False

    def _get_credentials(self) -> tuple[str, str]:
        """Get API credentials from vault or .env."""
        api_key = os.environ.get("COINBASE_API_KEY", "")
        api_secret = os.environ.get("COINBASE_API_SECRET", "")

        if not api_key or not api_secret:
            try:
                from agentic_hub.core.secrets import get_vault
                vault = get_vault()
                if vault:
                    api_key = vault.retrieve("COINBASE_API_KEY") or api_key
                    api_secret = vault.retrieve("COINBASE_API_SECRET") or api_secret
            except Exception:
                pass

        return api_key, api_secret

    def _ensure_client(self):
        """Initialize the Coinbase client lazily."""
        if self._initialized:
            return

        api_key, api_secret = self._get_credentials()
        if not api_key or not api_secret:
            raise ValueError("COINBASE_API_KEY and COINBASE_API_SECRET required")

        try:
            from coinbase.rest import RESTClient
            self._client = RESTClient(api_key=api_key, api_secret=api_secret)
            self._initialized = True
            logger.info("Coinbase client initialized")
        except Exception as e:
            raise ValueError(f"Coinbase init failed: {e}")

    def get_accounts(self) -> list[dict]:
        """Fetch all Coinbase accounts with balances."""
        self._ensure_client()
        try:
            accounts = self._client.get_accounts()
            result = []
            for acct in accounts.accounts:
                bal = float(acct.available_balance.value) if acct.available_balance else 0
                if bal > 0.001:  # Skip dust
                    result.append({
                        "id": acct.uuid,
                        "name": acct.name,
                        "currency": acct.currency,
                        "balance": bal,
                        "hold": float(acct.hold.value) if acct.hold else 0,
                        "type": acct.type,
                    })
            return result
        except Exception as e:
            logger.error(f"Coinbase get_accounts failed: {e}")
            return []

    def get_portfolio_value(self) -> float:
        """Get total portfolio value in USD."""
        accounts = self.get_accounts()
        total = 0.0
        for acct in accounts:
            if acct["currency"] == "USD":
                total += acct["balance"]
            else:
                # Get USD price
                price = self.get_price(f"{acct['currency']}-USD")
                if price:
                    total += acct["balance"] * price
        return total

    def get_price(self, product_id: str = "BTC-USD") -> float | None:
        """Get current price for a trading pair."""
        self._ensure_client()
        try:
            product = self._client.get_product(product_id)
            return float(product.price) if product.price else None
        except Exception as e:
            logger.error(f"Coinbase price fetch failed for {product_id}: {e}")
            return None

    def buy(
        self,
        product_id: str,
        amount_usd: float | None = None,
        quantity: float | None = None,
        order_type: str = "market",
        limit_price: float | None = None,
    ) -> dict:
        """Place a buy order.

        Args:
            product_id: Trading pair (e.g., "BTC-USD")
            amount_usd: Dollar amount to spend (for market orders)
            quantity: Quantity of asset to buy
            order_type: "market" or "limit"
            limit_price: Price for limit orders
        """
        self._ensure_client()
        import uuid

        client_order_id = str(uuid.uuid4())

        try:
            if order_type == "market":
                if amount_usd:
                    order = self._client.market_order_buy(
                        client_order_id=client_order_id,
                        product_id=product_id,
                        quote_size=str(amount_usd),
                    )
                elif quantity:
                    order = self._client.market_order_buy(
                        client_order_id=client_order_id,
                        product_id=product_id,
                        base_size=str(quantity),
                    )
                else:
                    return {"error": "amount_usd or quantity required"}
            elif order_type == "limit" and limit_price:
                order = self._client.limit_order_gtc_buy(
                    client_order_id=client_order_id,
                    product_id=product_id,
                    base_size=str(quantity or 0),
                    limit_price=str(limit_price),
                )
            else:
                return {"error": "Invalid order type or missing limit_price"}

            logger.info(f"Coinbase BUY {product_id}: {order}")
            return {
                "status": "ok",
                "order_id": getattr(order, 'order_id', client_order_id),
                "product": product_id,
                "side": "buy",
                "type": order_type,
            }
        except Exception as e:
            logger.error(f"Coinbase buy failed: {e}")
            return {"error": str(e)}

    def sell(
        self,
        product_id: str,
        quantity: float | None = None,
        amount_usd: float | None = None,
        order_type: str = "market",
        limit_price: float | None = None,
    ) -> dict:
        """Place a sell order."""
        self._ensure_client()
        import uuid

        client_order_id = str(uuid.uuid4())

        try:
            if order_type == "market":
                if quantity:
                    order = self._client.market_order_sell(
                        client_order_id=client_order_id,
                        product_id=product_id,
                        base_size=str(quantity),
                    )
                elif amount_usd:
                    order = self._client.market_order_sell(
                        client_order_id=client_order_id,
                        product_id=product_id,
                        quote_size=str(amount_usd),
                    )
                else:
                    return {"error": "quantity or amount_usd required"}
            elif order_type == "limit" and limit_price:
                order = self._client.limit_order_gtc_sell(
                    client_order_id=client_order_id,
                    product_id=product_id,
                    base_size=str(quantity or 0),
                    limit_price=str(limit_price),
                )
            else:
                return {"error": "Invalid order type or missing limit_price"}

            logger.info(f"Coinbase SELL {product_id}: {order}")
            return {
                "status": "ok",
                "order_id": getattr(order, 'order_id', client_order_id),
                "product": product_id,
                "side": "sell",
                "type": order_type,
            }
        except Exception as e:
            logger.error(f"Coinbase sell failed: {e}")
            return {"error": str(e)}

    def get_orders(self, product_id: str = "", status: str = "OPEN") -> list[dict]:
        """Get orders, optionally filtered by product and status."""
        self._ensure_client()
        try:
            orders = self._client.list_orders(
                product_id=product_id or None,
                order_status=[status] if status else None,
            )
            return [
                {
                    "id": o.order_id,
                    "product": o.product_id,
                    "side": o.side,
                    "type": o.order_type,
                    "status": o.status,
                    "size": o.size,
                    "price": o.price,
                    "created": str(o.created_time),
                }
                for o in (orders.orders or [])
            ]
        except Exception as e:
            logger.error(f"Coinbase get_orders failed: {e}")
            return []

    def cancel_order(self, order_id: str) -> bool:
        """Cancel an open order."""
        self._ensure_client()
        try:
            self._client.cancel_orders([order_id])
            return True
        except Exception as e:
            logger.error(f"Coinbase cancel failed: {e}")
            return False

    @property
    def is_configured(self) -> bool:
        api_key, api_secret = self._get_credentials()
        return bool(api_key and api_secret)


# Singleton
_client: CoinbaseClient | None = None


def get_coinbase() -> CoinbaseClient:
    global _client
    if _client is None:
        _client = CoinbaseClient()
    return _client
