"""Real market-data providers and a small failover router.

The dashboard consumes adjusted/close daily prices through one provider-neutral
interface.  Providers are intentionally kept here so the metric code remains
deterministic and easy to validate.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd
import requests


ASSETS = ("QQQ", "CGDV", "VTV", "SCHD")
DEFAULT_LOOKBACK_YEARS = 12


class ProviderError(RuntimeError):
    pass


def _as_series(rows: dict[str, float], ticker: str) -> pd.Series:
    if not rows:
        raise ProviderError(f"{ticker}: provider returned no daily prices")
    series = pd.Series(rows, dtype="float64")
    series.index = pd.to_datetime(series.index, errors="coerce")
    series = series[~series.index.isna()].sort_index()
    series = series[~series.index.duplicated(keep="last")]
    series = series[series > 0].rename(ticker)
    if series.empty:
        raise ProviderError(f"{ticker}: provider returned no positive prices")
    return series


class Provider:
    name = "provider"

    def fetch(self, ticker: str, start: date, end: date) -> pd.Series:
        raise NotImplementedError


class YahooChartProvider(Provider):
    """Yahoo's chart JSON endpoint; no key, suitable for personal research."""

    name = "yahoo_chart"

    def fetch(self, ticker: str, start: date, end: date) -> pd.Series:
        period1 = int(datetime.combine(start, datetime.min.time(), tzinfo=timezone.utc).timestamp())
        period2 = int(datetime.combine(end + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc).timestamp())
        # query2 is less prone to the edge rate limit; query1 remains a fallback.
        urls = [f"https://query2.finance.yahoo.com/v8/finance/chart/{ticker}", f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}"]
        try:
            response = None
            last_error = None
            for url in urls:
                try:
                    candidate = requests.get(url, params={"period1": period1, "period2": period2, "interval": "1d", "events": "history"}, headers={"User-Agent": "PairAtlas/1.0 research-dashboard"}, timeout=10)
                    candidate.raise_for_status()
                    response = candidate
                    break
                except requests.RequestException as exc:
                    last_error = exc
            if response is None:
                raise ProviderError(f"all Yahoo endpoints failed ({last_error})")
            payload = response.json()
            result = (payload.get("chart") or {}).get("result") or []
            if not result:
                raise ProviderError("empty chart result")
            result = result[0]
            timestamps = result.get("timestamp") or []
            quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
            adjusted = ((result.get("indicators") or {}).get("adjclose") or [{}])[0].get("adjclose") or []
            closes = adjusted if any(value is not None for value in adjusted) else (quote.get("close") or [])
            regular_end = (((result.get("meta") or {}).get("currentTradingPeriod") or {}).get("regular") or {}).get("end")
            current_day_complete = bool(regular_end) and datetime.now(timezone.utc).timestamp() >= float(regular_end) + 60
            # Yahoo can report the next regular session in metadata before the
            # prior session's daily candle is published. Use the metadata
            # session date when filtering incomplete candles; using today's
            # New York date can incorrectly discard a completed prior-day close.
            current_trading_day = (
                datetime.fromtimestamp(float(regular_end), tz=timezone.utc).astimezone(ZoneInfo("America/New_York")).date()
                if regular_end
                else datetime.now(ZoneInfo("America/New_York")).date()
            )
            rows = {
                datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat(): value
                for ts, value in zip(timestamps, closes)
                if value is not None and (datetime.fromtimestamp(ts, tz=timezone.utc).date() != current_trading_day or current_day_complete)
            }
            return _as_series(rows, ticker)
        except (requests.RequestException, ValueError, KeyError, TypeError) as exc:
            raise ProviderError(f"{ticker}: Yahoo request failed ({exc})") from exc


class NasdaqHistoricalProvider(Provider):
    """Nasdaq's public historical JSON endpoint; no key or CSV download."""

    name = "nasdaq_historical"

    def fetch(self, ticker: str, start: date, end: date) -> pd.Series:
        try:
            response = requests.get(
                f"https://api.nasdaq.com/api/quote/{ticker}/historical",
                params={"assetclass": "etf", "fromdate": start.isoformat(), "limit": 5000, "offset": 0},
                headers={
                    "Accept": "application/json, text/plain, */*",
                    "Referer": "https://www.nasdaq.com/",
                    "User-Agent": "PairAtlas/1.0 research-dashboard",
                },
                timeout=10,
            )
            response.raise_for_status()
            payload = response.json()
            data = payload.get("data") or {}
            rows = ((data.get("tradesTable") or {}).get("rows") or [])
            if not rows:
                status = payload.get("status") or {}
                raise ProviderError(status.get("developerMessage") or f"{ticker}: Nasdaq returned no historical rows")
            parsed = {}
            for item in rows:
                raw_day = str(item.get("date") or "")
                raw_close = str(item.get("close") or "").replace(",", "").replace("$", "").strip()
                try:
                    day = datetime.strptime(raw_day, "%m/%d/%Y").date().isoformat()
                    close = float(raw_close)
                except (TypeError, ValueError):
                    continue
                parsed[day] = close
            return _as_series(parsed, ticker).loc[str(start):str(end)]
        except ProviderError:
            raise
        except (requests.RequestException, ValueError, KeyError, TypeError) as exc:
            raise ProviderError(f"{ticker}: Nasdaq request failed ({exc})") from exc


@dataclass
class MarketSnapshot:
    prices: pd.DataFrame
    source: str
    fetched_at: str
    provider_errors: dict[str, list[str]]


class MarketDataRouter:
    def __init__(self, ttl_seconds: int = 900):
        self.ttl_seconds = ttl_seconds
        self._cache: tuple[float, MarketSnapshot] | None = None
        self._cache_session_day: str | None = None
        self.providers = self._make_providers()

    @staticmethod
    def _make_providers() -> list[Provider]:
        configured = [x.strip().lower() for x in os.getenv("MARKET_DATA_PROVIDERS", "yahoo_chart,nasdaq_historical").split(",") if x.strip()]
        all_providers: dict[str, Provider] = {"yahoo_chart": YahooChartProvider(), "nasdaq_historical": NasdaqHistoricalProvider()}
        return [all_providers[name] for name in configured if name in all_providers]

    def snapshot(self, tickers: tuple[str, ...] = ASSETS, years: int = DEFAULT_LOOKBACK_YEARS) -> MarketSnapshot:
        now_ny = datetime.now(timezone.utc).astimezone(ZoneInfo("America/New_York"))
        completed_session_day = (
            now_ny.date().isoformat()
            if now_ny.weekday() < 5 and (now_ny.hour * 60 + now_ny.minute) >= 16 * 60 + 1
            else None
        )
        if self._cache:
            cached = self._cache[1]
            complete = all(ticker in cached.prices.columns and cached.prices[ticker].notna().sum() >= 40 for ticker in tickers)
            # Keep one complete daily snapshot throughout the trading session.
            # A new provider request is allowed only after the next regular
            # close; this mirrors the Worker and avoids 15-minute API polling.
            if complete and (completed_session_day is None or self._cache_session_day == completed_session_day):
                return cached
            if not complete and time.time() - self._cache[0] < min(self.ttl_seconds, 60):
                return cached
        end = date.today()
        start = end - timedelta(days=365 * years)
        provider_errors: dict[str, list[str]] = {}
        for provider in self.providers:
            columns: dict[str, pd.Series] = {}
            failures: dict[str, str] = {}
            for ticker in tickers:
                try:
                    series = provider.fetch(ticker, start, end)
                    if len(series) < 40:
                        raise ProviderError("too few daily observations")
                    columns[ticker] = series
                except ProviderError as exc:
                    failures[ticker] = str(exc)
            if len(columns) == len(tickers):
                prices = pd.concat(columns.values(), axis=1).sort_index().reindex(columns=tickers)
                source = ", ".join(f"{ticker}:{provider.name}" for ticker in tickers)
                snapshot = MarketSnapshot(prices, source, datetime.now(timezone.utc).isoformat(), {})
                self._cache = (time.time(), snapshot)
                self._cache_session_day = completed_session_day
                return snapshot
            for ticker, error in failures.items():
                provider_errors.setdefault(ticker, []).append(f"{provider.name}: {error}")
        prices = pd.DataFrame(columns=tickers)
        source = "unavailable"
        errors = provider_errors or {ticker: ["no provider configured"] for ticker in tickers}
        snapshot = MarketSnapshot(prices, source, datetime.now(timezone.utc).isoformat(), errors)
        self._cache = (time.time(), snapshot)
        self._cache_session_day = completed_session_day
        return snapshot


router = MarketDataRouter()
