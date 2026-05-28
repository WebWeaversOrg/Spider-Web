"""Jupiter V6 Swap client — DEX aggregator for Solana token swaps.

Keyless API for quotes, requires wallet signing for execution.
Docs: https://station.jup.ag/docs/apis/swap-api

Also includes DeFiLlama yield data (completely free, no auth).
"""
from __future__ import annotations

import logging
import os
import time
from typing import Any

import httpx

logger = logging.getLogger(__name__)

JUPITER_API = "https://quote-api.jup.ag/v6"
DEFILLAMA_API = "https://api.llama.fi"
DEFILLAMA_YIELDS = "https://yields.llama.fi"

_CACHE: dict[str, tuple[float, Any]] = {}
_CACHE_TTL = 10.0


def _cached(key: str, ttl: float = _CACHE_TTL) -> Any | None:
    if key in _CACHE:
        ts, val = _CACHE[key]
        if time.time() - ts < ttl:
            return val
    return None


def _set_cache(key: str, val: Any) -> None:
    _CACHE[key] = (time.time(), val)


class JupiterClient:
    """Async client for Jupiter V6 swap API (Solana)."""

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
            return {"error": f"HTTP {e.response.status_code}"}
        except Exception as e:
            return {"error": str(e)}

    # ── Jupiter Swap (Solana) ────────────────────────────────

    # Common Solana token mints
    SOL = "So11111111111111111111111111111111111111112"
    USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"

    async def get_quote(
        self,
        input_mint: str,
        output_mint: str,
        amount: int,
        slippage_bps: int = 50,
    ) -> dict:
        """Get best swap route. Amount is in smallest unit (lamports for SOL).

        slippage_bps: 50 = 0.5% slippage tolerance
        """
        params = {
            "inputMint": input_mint,
            "outputMint": output_mint,
            "amount": str(amount),
            "slippageBps": slippage_bps,
        }
        return await self._get(f"{JUPITER_API}/quote", params)

    async def get_swap_transaction(self, quote_response: dict, user_pubkey: str) -> dict:
        """Get serialized swap transaction from a quote. Needs signing before broadcast."""
        client = await self._get_client()
        try:
            r = await client.post(
                f"{JUPITER_API}/swap",
                json={
                    "quoteResponse": quote_response,
                    "userPublicKey": user_pubkey,
                    "wrapAndUnwrapSol": True,
                },
            )
            r.raise_for_status()
            return r.json()
        except Exception as e:
            return {"error": str(e)}

    async def execute_swap(
        self, input_mint: str, output_mint: str, amount: int, slippage_bps: int = 50,
    ) -> dict:
        """Full swap: quote → transaction → sign → broadcast.
        Requires SOLANA_PRIVATE_KEY in .env.
        """
        wallet_key = os.environ.get("SOLANA_PRIVATE_KEY", "")
        if not wallet_key:
            return {
                "error": "SOLANA_PRIVATE_KEY not set in .env. "
                "Create a Solana wallet and fund it to swap."
            }
        # Get quote
        quote = await self.get_quote(input_mint, output_mint, amount, slippage_bps)
        if "error" in quote:
            return quote
        # TODO: Sign and broadcast when wallet is configured
        # from solders.keypair import Keypair
        # from solders.transaction import VersionedTransaction
        return {"error": "Swap execution not yet implemented — wallet signing pending", "quote": quote}

    # ── DeFiLlama Yields (free, no auth) ────────────────────

    async def get_top_yields(self, chain: str = "", stablecoin: bool = False, limit: int = 20) -> list[dict]:
        """Get top DeFi yields from DeFiLlama."""
        data = await self._get(f"{DEFILLAMA_YIELDS}/pools")
        if isinstance(data, dict) and "error" in data:
            return [data]

        pools = data.get("data", data) if isinstance(data, dict) else data
        if not isinstance(pools, list):
            return [{"error": "Unexpected response format"}]

        # Filter
        filtered = []
        for p in pools:
            if not isinstance(p, dict):
                continue
            if chain and p.get("chain", "").lower() != chain.lower():
                continue
            if stablecoin and not p.get("stablecoin", False):
                continue
            apy = p.get("apy", 0)
            tvl = p.get("tvlUsd", 0)
            if apy > 0 and tvl > 100_000:  # Filter noise
                filtered.append({
                    "pool": p.get("pool", ""),
                    "project": p.get("project", ""),
                    "chain": p.get("chain", ""),
                    "symbol": p.get("symbol", ""),
                    "apy": round(apy, 2),
                    "tvl": round(tvl, 0),
                    "stablecoin": p.get("stablecoin", False),
                })

        filtered.sort(key=lambda x: x["apy"], reverse=True)
        return filtered[:limit]

    async def get_protocol_tvl(self, protocol: str) -> dict:
        """Get TVL data for a specific protocol."""
        return await self._get(f"{DEFILLAMA_API}/protocol/{protocol}")


# Singleton
_client: JupiterClient | None = None


def get_jupiter() -> JupiterClient:
    global _client
    if _client is None:
        _client = JupiterClient()
    return _client
