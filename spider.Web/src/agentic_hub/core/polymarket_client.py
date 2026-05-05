"""Polymarket CLOB client — read markets + place orders on prediction markets.

Uses the Gamma API (free, no auth) for market data and the CLOB API
for order book + order placement (requires wallet signature for writes).

Docs: https://docs.polymarket.com/
"""
from __future__ import annotations

import logging
import os
import time
from typing import Any

import httpx

logger = logging.getLogger(__name__)

GAMMA_API = "https://gamma-api.polymarket.com"
CLOB_API = "https://clob.polymarket.com"

_CACHE: dict[str, tuple[float, Any]] = {}
_CACHE_TTL = 5.0  # seconds


def _cached(key: str) -> Any | None:
    if key in _CACHE:
        ts, val = _CACHE[key]
        if time.time() - ts < _CACHE_TTL:
            return val
    return None


def _set_cache(key: str, val: Any) -> None:
    _CACHE[key] = (time.time(), val)


class PolymarketClient:
    """Async client for Polymarket Gamma + CLOB APIs."""

    def __init__(self):
        self._client: httpx.AsyncClient | None = None

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=15, follow_redirects=True)
        return self._client

    async def _get(self, url: str, params: dict | None = None) -> dict | list:
        cache_key = f"{url}:{params}"
        cached = _cached(cache_key)
        if cached is not None:
            return cached
        client = await self._get_client()
        try:
            r = await client.get(url, params=params)
            r.raise_for_status()
            data = r.json()
            _set_cache(cache_key, data)
            return data
        except httpx.HTTPStatusError as e:
            logger.warning("Polymarket HTTP %d: %s", e.response.status_code, url)
            return {"error": f"HTTP {e.response.status_code}"}
        except Exception as e:
            logger.warning("Polymarket request failed: %s", e)
            return {"error": str(e)}

    # ── Market Data (Gamma API — free, no auth) ─────────────

    async def list_markets(
        self, limit: int = 50, active: bool = True, order: str = "volume24hr",
    ) -> list[dict]:
        """List prediction markets sorted by volume."""
        params = {"limit": limit, "active": active, "order": order, "ascending": False}
        data = await self._get(f"{GAMMA_API}/markets", params)
        if isinstance(data, dict) and "error" in data:
            return [data]
        return data if isinstance(data, list) else [data]

    async def get_market(self, condition_id: str) -> dict:
        """Get a single market by condition ID."""
        return await self._get(f"{GAMMA_API}/markets/{condition_id}")

    async def search_markets(self, query: str, limit: int = 20) -> list[dict]:
        """Search markets by keyword."""
        params = {"_q": query, "limit": limit, "active": True}
        data = await self._get(f"{GAMMA_API}/markets", params)
        return data if isinstance(data, list) else [data]

    # ── Order Book (CLOB API — free for reads) ──────────────

    async def get_order_book(self, token_id: str) -> dict:
        """Get order book for a market outcome token."""
        return await self._get(f"{CLOB_API}/book", {"token_id": token_id})

    async def get_prices(self, token_ids: list[str]) -> dict:
        """Get current prices for outcome tokens."""
        return await self._get(f"{CLOB_API}/prices", {"token_ids": ",".join(token_ids)})

    async def get_midpoint(self, token_id: str) -> dict:
        """Get midpoint price for a token."""
        return await self._get(f"{CLOB_API}/midpoint", {"token_id": token_id})

    # ── Order Placement (requires wallet — future) ──────────

    async def place_order(self, order: dict) -> dict:
        """Place an order on the CLOB. Requires wallet configuration.

        order should contain: token_id, side (BUY/SELL), price, size
        """
        wallet_key = os.environ.get("POLYMARKET_PRIVATE_KEY", "")
        if not wallet_key:
            return {
                "error": "POLYMARKET_PRIVATE_KEY not set in .env. "
                "Generate a wallet and fund it with USDC on Polygon to trade."
            }
        # TODO: Implement py-clob-client signing when wallet is configured
        # from py_clob_client.client import ClobClient
        # client = ClobClient(CLOB_API, key=wallet_key, chain_id=137)
        # return client.create_order(order)
        return {"error": "Order placement not yet implemented — wallet signing pending"}


# Singleton
_client: PolymarketClient | None = None


def get_polymarket() -> PolymarketClient:
    global _client
    if _client is None:
        _client = PolymarketClient()
    return _client
