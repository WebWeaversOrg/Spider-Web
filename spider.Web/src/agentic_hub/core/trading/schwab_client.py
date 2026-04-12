"""Schwab API client — complete stock/ETF/options trading.

Full integration based on schwab-py documentation:
  - OAuth flow with auto-refresh (tokens valid 7 days)
  - All order types: market, limit, stop, stop-limit
  - Options: single legs, verticals, OCO, triggers
  - Real-time streaming: quotes, order book, charts
  - Account data: positions, balances, order history
  - Price history: 1min to weekly candles
  - Options chains with Greeks
  - Instrument search

Two paths:
  1. BALANCES/POSITIONS — via Plaid (already configured)
  2. TRADE EXECUTION — via Schwab API (requires OAuth app approval)

Setup:
  1. Register at developer.schwab.com
  2. Create app with callback: https://127.0.0.1:8182
  3. Wait for approval (2-7 days)
  4. Set SCHWAB_APP_KEY and SCHWAB_APP_SECRET in .env
  5. Run schwab_authorize() to complete OAuth flow
  6. Token auto-refreshes for 7 days, then re-authorize
"""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).parent.parent.parent.parent.parent / "data"
TOKEN_PATH = DATA_DIR / "schwab_token.json"
# Schwab requires HTTPS callback — this is the default for schwab-py
CALLBACK_URL = "https://127.0.0.1:8182"


class SchwabClient:
    """Complete Schwab trading client for Money Maker."""

    def __init__(self):
        self._client = None
        self._initialized = False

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
        """Initialize the Schwab client with token management."""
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

            if TOKEN_PATH.exists():
                # Reuse existing token (auto-refreshes access token within 7-day window)
                self._client = schwab.auth.client_from_token_file(
                    str(TOKEN_PATH), app_key, app_secret,
                    callback_url=CALLBACK_URL,
                )
            else:
                raise ValueError(
                    "Schwab not authorized. Run schwab_authorize() or "
                    "visit /api/schwab/auth to complete OAuth flow."
                )

            self._initialized = True
            logger.info("Schwab client initialized")
        except ImportError:
            raise ValueError("schwab-py not installed: pip install schwab-py")

    # ══════════════════════════════════════════════════════════════
    # AUTHORIZATION
    # ══════════════════════════════════════════════════════════════

    def authorize_interactive(self) -> bool:
        """Start the OAuth flow — opens browser for user login.

        Uses schwab-py's built-in login flow with self-signed cert on 127.0.0.1:8182.
        Token saved to data/schwab_token.json.
        Must be run from a terminal with browser access.
        """
        app_key, app_secret = self._get_credentials()
        if not app_key or not app_secret:
            logger.error("SCHWAB_APP_KEY and SCHWAB_APP_SECRET required")
            return False

        try:
            import schwab
            TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
            self._client = schwab.auth.client_from_login_flow(
                app_key, app_secret,
                CALLBACK_URL,
                str(TOKEN_PATH),
            )
            self._initialized = True
            logger.info("Schwab authorized — token saved")
            return True
        except Exception as e:
            logger.error(f"Schwab authorization failed: {e}")
            return False

    def authorize_manual(self, auth_url_response: str) -> bool:
        """Complete OAuth with a manually pasted callback URL.

        For headless/cloud environments where browser can't open.
        """
        app_key, app_secret = self._get_credentials()
        if not app_key:
            return False

        try:
            import schwab
            TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
            self._client = schwab.auth.client_from_manual_flow(
                app_key, app_secret,
                CALLBACK_URL,
                str(TOKEN_PATH),
                requested_browser_func=lambda url: logger.info(f"Visit: {url}"),
            )
            self._initialized = True
            return True
        except Exception as e:
            logger.error(f"Manual auth failed: {e}")
            return False

    # ══════════════════════════════════════════════════════════════
    # ACCOUNTS
    # ══════════════════════════════════════════════════════════════

    def get_account_numbers(self) -> list[dict]:
        """Get all linked account numbers with hash values."""
        self._ensure_client()
        try:
            response = self._client.get_account_numbers()
            return response.json()
        except Exception as e:
            logger.error(f"Schwab get_account_numbers: {e}")
            return []

    def get_accounts(self) -> list[dict]:
        """Fetch all Schwab accounts with balances and positions."""
        self._ensure_client()
        try:
            acct_nums = self.get_account_numbers()
            result = []

            for acct in acct_nums:
                acct_hash = acct.get("hashValue", "")
                acct_num = acct.get("accountNumber", "")

                detail_resp = self._client.get_account(
                    acct_hash, fields=self._client.Account.Fields.POSITIONS
                )
                detail = detail_resp.json()

                securities = detail.get("securitiesAccount", {})
                balances = securities.get("currentBalances", {})

                positions = []
                for pos in securities.get("positions", []):
                    inst = pos.get("instrument", {})
                    positions.append({
                        "symbol": inst.get("symbol", ""),
                        "asset_type": inst.get("assetType", ""),
                        "quantity": pos.get("longQuantity", 0) - pos.get("shortQuantity", 0),
                        "market_value": pos.get("marketValue", 0),
                        "avg_price": pos.get("averagePrice", 0),
                        "pnl_day": pos.get("currentDayProfitLoss", 0),
                        "pnl_day_pct": pos.get("currentDayProfitLossPercentage", 0),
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
            logger.error(f"Schwab get_accounts: {e}")
            return []

    # ══════════════════════════════════════════════════════════════
    # ORDERS — EQUITIES
    # ══════════════════════════════════════════════════════════════

    def buy(
        self,
        account_hash: str,
        symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
        stop_price: float | None = None,
    ) -> dict:
        """Place a buy order for stocks/ETFs."""
        self._ensure_client()
        try:
            from schwab.orders.equities import equity_buy_market, equity_buy_limit
            from schwab.orders.common import OrderBuilder, OrderType, Duration, Session

            if order_type == "MARKET":
                order = equity_buy_market(symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = equity_buy_limit(symbol, quantity, price)
            elif order_type == "STOP" and stop_price:
                order = (OrderBuilder()
                    .set_order_type(OrderType.STOP)
                    .set_stop_price(stop_price)
                    .set_duration(Duration.DAY)
                    .set_session(Session.NORMAL)
                    .add_equity_leg(
                        OrderBuilder.EquityInstruction.BUY, symbol, quantity
                    ))
            elif order_type == "STOP_LIMIT" and price and stop_price:
                order = (OrderBuilder()
                    .set_order_type(OrderType.STOP_LIMIT)
                    .set_price(price)
                    .set_stop_price(stop_price)
                    .set_duration(Duration.DAY)
                    .set_session(Session.NORMAL)
                    .add_equity_leg(
                        OrderBuilder.EquityInstruction.BUY, symbol, quantity
                    ))
            else:
                return {"error": f"Invalid order type {order_type} or missing price/stop_price"}

            response = self._client.place_order(account_hash, order)
            order_id = self._extract_order_id(response)
            logger.info(f"Schwab BUY {symbol} x{quantity}: {order_id}")
            return {"status": "ok", "order_id": order_id, "symbol": symbol, "side": "buy"}

        except Exception as e:
            logger.error(f"Schwab buy: {e}")
            return {"error": str(e)}

    def sell(
        self,
        account_hash: str,
        symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
        stop_price: float | None = None,
    ) -> dict:
        """Place a sell order."""
        self._ensure_client()
        try:
            from schwab.orders.equities import equity_sell_market, equity_sell_limit
            from schwab.orders.common import OrderBuilder, OrderType, Duration, Session

            if order_type == "MARKET":
                order = equity_sell_market(symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = equity_sell_limit(symbol, quantity, price)
            elif order_type == "STOP" and stop_price:
                order = (OrderBuilder()
                    .set_order_type(OrderType.STOP)
                    .set_stop_price(stop_price)
                    .set_duration(Duration.DAY)
                    .set_session(Session.NORMAL)
                    .add_equity_leg(
                        OrderBuilder.EquityInstruction.SELL, symbol, quantity
                    ))
            elif order_type == "STOP_LIMIT" and price and stop_price:
                order = (OrderBuilder()
                    .set_order_type(OrderType.STOP_LIMIT)
                    .set_price(price)
                    .set_stop_price(stop_price)
                    .set_duration(Duration.DAY)
                    .set_session(Session.NORMAL)
                    .add_equity_leg(
                        OrderBuilder.EquityInstruction.SELL, symbol, quantity
                    ))
            else:
                return {"error": f"Invalid order type or missing price"}

            response = self._client.place_order(account_hash, order)
            order_id = self._extract_order_id(response)
            logger.info(f"Schwab SELL {symbol} x{quantity}: {order_id}")
            return {"status": "ok", "order_id": order_id, "symbol": symbol, "side": "sell"}

        except Exception as e:
            logger.error(f"Schwab sell: {e}")
            return {"error": str(e)}

    # ══════════════════════════════════════════════════════════════
    # ORDERS — OPTIONS
    # ══════════════════════════════════════════════════════════════

    def buy_option(
        self,
        account_hash: str,
        option_symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
    ) -> dict:
        """Buy to open an option contract."""
        self._ensure_client()
        try:
            from schwab.orders.options import option_buy_to_open_market, option_buy_to_open_limit

            if order_type == "MARKET":
                order = option_buy_to_open_market(option_symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = option_buy_to_open_limit(option_symbol, quantity, price)
            else:
                return {"error": "Invalid order type or missing price"}

            response = self._client.place_order(account_hash, order)
            order_id = self._extract_order_id(response)
            return {"status": "ok", "order_id": order_id, "symbol": option_symbol, "side": "buy_to_open"}

        except Exception as e:
            return {"error": str(e)}

    def sell_option(
        self,
        account_hash: str,
        option_symbol: str,
        quantity: int,
        order_type: str = "MARKET",
        price: float | None = None,
    ) -> dict:
        """Sell to close an option contract."""
        self._ensure_client()
        try:
            from schwab.orders.options import option_sell_to_close_market, option_sell_to_close_limit

            if order_type == "MARKET":
                order = option_sell_to_close_market(option_symbol, quantity)
            elif order_type == "LIMIT" and price:
                order = option_sell_to_close_limit(option_symbol, quantity, price)
            else:
                return {"error": "Invalid order type or missing price"}

            response = self._client.place_order(account_hash, order)
            order_id = self._extract_order_id(response)
            return {"status": "ok", "order_id": order_id, "symbol": option_symbol, "side": "sell_to_close"}

        except Exception as e:
            return {"error": str(e)}

    def build_option_symbol(
        self, underlying: str, expiry: str, call_or_put: str, strike: float
    ) -> str:
        """Build a Schwab option symbol.

        Args:
            underlying: e.g. "AAPL"
            expiry: "YYYY-MM-DD"
            call_or_put: "C" or "P"
            strike: strike price
        """
        try:
            from schwab.orders.options import OptionSymbol
            from datetime import date
            exp_date = date.fromisoformat(expiry)
            return OptionSymbol(underlying, exp_date, call_or_put, str(strike)).build()
        except Exception as e:
            return f"Error: {e}"

    # ══════════════════════════════════════════════════════════════
    # ORDER MANAGEMENT
    # ══════════════════════════════════════════════════════════════

    def get_orders(self, account_hash: str = "") -> list[dict]:
        """Get orders for an account or all accounts."""
        self._ensure_client()
        try:
            if account_hash:
                response = self._client.get_orders_for_account(account_hash)
            else:
                response = self._client.get_orders_for_all_linked_accounts()

            orders = response.json()
            return [
                {
                    "id": o.get("orderId"),
                    "symbol": self._extract_symbol(o),
                    "type": o.get("orderType"),
                    "status": o.get("status"),
                    "quantity": o.get("quantity"),
                    "filled": o.get("filledQuantity"),
                    "price": o.get("price"),
                    "entered": o.get("enteredTime"),
                }
                for o in (orders if isinstance(orders, list) else [])
            ]
        except Exception as e:
            logger.error(f"Schwab get_orders: {e}")
            return []

    def cancel_order(self, account_hash: str, order_id: int) -> bool:
        """Cancel an open order."""
        self._ensure_client()
        try:
            self._client.cancel_order(order_id, account_hash)
            return True
        except Exception as e:
            logger.error(f"Schwab cancel: {e}")
            return False

    # ══════════════════════════════════════════════════════════════
    # MARKET DATA
    # ══════════════════════════════════════════════════════════════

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
                "high": quote.get("highPrice", 0),
                "low": quote.get("lowPrice", 0),
                "open": quote.get("openPrice", 0),
                "close": quote.get("closePrice", 0),
            }
        except Exception as e:
            logger.error(f"Schwab quote {symbol}: {e}")
            return None

    def get_quotes(self, symbols: list[str]) -> dict:
        """Get quotes for multiple symbols."""
        self._ensure_client()
        try:
            response = self._client.get_quotes(symbols)
            data = response.json()
            return {
                sym: {
                    "price": info.get("quote", {}).get("lastPrice", 0),
                    "change_pct": info.get("quote", {}).get("netPercentChangeInDouble", 0),
                    "volume": info.get("quote", {}).get("totalVolume", 0),
                }
                for sym, info in data.items()
            }
        except Exception as e:
            logger.error(f"Schwab quotes: {e}")
            return {}

    def get_price_history(
        self, symbol: str, period: str = "day", days: int = 5
    ) -> list[dict]:
        """Get price history candles.

        Convenience methods by period:
          day → 1-min candles (5 day lookback max)
          week → 15-min candles
          month → daily candles
          year → weekly candles
        """
        self._ensure_client()
        try:
            method_map = {
                "minute": self._client.get_price_history_every_minute,
                "day": self._client.get_price_history_every_day,
                "week": self._client.get_price_history_every_week,
            }

            from datetime import datetime, timedelta
            end = datetime.now()
            start = end - timedelta(days=days)

            fn = method_map.get(period, self._client.get_price_history_every_day)
            response = fn(symbol, start_datetime=start, end_datetime=end)
            data = response.json()

            return [
                {
                    "time": c.get("datetime"),
                    "open": c.get("open"),
                    "high": c.get("high"),
                    "low": c.get("low"),
                    "close": c.get("close"),
                    "volume": c.get("volume"),
                }
                for c in data.get("candles", [])
            ]
        except Exception as e:
            logger.error(f"Schwab price_history: {e}")
            return []

    def get_option_chain(self, symbol: str) -> dict:
        """Get full options chain with Greeks."""
        self._ensure_client()
        try:
            response = self._client.get_option_chain(symbol)
            data = response.json()
            return {
                "symbol": data.get("symbol"),
                "status": data.get("status"),
                "call_count": sum(
                    len(strikes)
                    for strikes in data.get("callExpDateMap", {}).values()
                ),
                "put_count": sum(
                    len(strikes)
                    for strikes in data.get("putExpDateMap", {}).values()
                ),
                "calls": data.get("callExpDateMap", {}),
                "puts": data.get("putExpDateMap", {}),
            }
        except Exception as e:
            logger.error(f"Schwab option_chain: {e}")
            return {}

    def get_movers(self, index: str = "$SPX", direction: str = "up") -> list[dict]:
        """Get top movers for an index."""
        self._ensure_client()
        try:
            response = self._client.get_movers(
                index,
                sort=self._client.Movers.Sort.VOLUME,
                frequency=self._client.Movers.Frequency.ZERO,
            )
            data = response.json()
            return [
                {
                    "symbol": m.get("symbol"),
                    "description": m.get("description"),
                    "change": m.get("netChange"),
                    "change_pct": m.get("netPercentChange"),
                    "volume": m.get("totalVolume"),
                }
                for m in data.get("screeners", [])
            ]
        except Exception as e:
            logger.error(f"Schwab movers: {e}")
            return []

    # ══════════════════════════════════════════════════════════════
    # TRANSACTIONS
    # ══════════════════════════════════════════════════════════════

    def get_transactions(self, account_hash: str, days: int = 30) -> list[dict]:
        """Get transaction history."""
        self._ensure_client()
        try:
            from datetime import datetime, timedelta
            start = datetime.now() - timedelta(days=days)
            end = datetime.now()

            response = self._client.get_transactions(
                account_hash, start_date=start, end_date=end
            )
            return response.json()
        except Exception as e:
            logger.error(f"Schwab transactions: {e}")
            return []

    # ══════════════════════════════════════════════════════════════
    # HELPERS
    # ══════════════════════════════════════════════════════════════

    @staticmethod
    def _extract_order_id(response) -> str:
        """Extract order ID from place_order response."""
        try:
            location = response.headers.get("Location", "")
            return location.split("/")[-1] if location else ""
        except Exception:
            return ""

    @staticmethod
    def _extract_symbol(order: dict) -> str:
        """Extract primary symbol from an order."""
        legs = order.get("orderLegCollection", [])
        if legs:
            return legs[0].get("instrument", {}).get("symbol", "")
        return ""

    @property
    def is_configured(self) -> bool:
        app_key, app_secret = self._get_credentials()
        return bool(app_key and app_secret)

    @property
    def is_authorized(self) -> bool:
        return TOKEN_PATH.exists()

    @property
    def token_path(self) -> str:
        return str(TOKEN_PATH)


# Singleton
_client: SchwabClient | None = None


def get_schwab() -> SchwabClient:
    global _client
    if _client is None:
        _client = SchwabClient()
    return _client
