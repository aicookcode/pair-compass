"""Prototype of Bo's defensive-ETF versus QQQ pair metric.

Input is a DataFrame indexed by trading date with adjusted close columns. The
module deliberately does not download data or place trades; it produces a
signal table that can be tested with any market-data provider.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

import numpy as np
import pandas as pd


DEFAULT_DEFENSIVE = ("CGDV", "VTV", "SCHD")


def _validate_prices(prices: pd.DataFrame, benchmark: str, defensives: Sequence[str]) -> None:
    required = [benchmark, *defensives]
    missing = [name for name in required if name not in prices.columns]
    if missing:
        raise ValueError(f"missing price columns: {missing}")
    if not isinstance(prices.index, pd.DatetimeIndex):
        raise TypeError("prices must use a DatetimeIndex")
    if prices.index.has_duplicates:
        raise ValueError("prices index contains duplicate dates")
    if not prices.index.is_monotonic_increasing:
        raise ValueError("prices index must be sorted ascending")
    if (prices[required] <= 0).any().any():
        raise ValueError("prices must be positive adjusted close values")


def _classify(
    change: pd.DataFrame,
    threshold: float,
    min_assets: int,
    confirm_days: int,
) -> pd.DataFrame:
    """Create votes, consensus and a confirmed state."""
    available = change.notna().sum(axis=1)
    risk_on = (change <= -threshold).sum(axis=1).astype("Int64")
    risk_off = (change >= threshold).sum(axis=1).astype("Int64")
    consensus = (risk_on - risk_off) / available.replace(0, np.nan)
    eligible = available >= min_assets
    on_candidate = eligible & (risk_on >= min_assets)
    off_candidate = eligible & (risk_off >= min_assets)

    confirmed = pd.Series(pd.NA, index=change.index, dtype="string")
    on_streak = on_candidate.astype(int).groupby((~on_candidate).cumsum()).cumsum()
    off_streak = off_candidate.astype(int).groupby((~off_candidate).cumsum()).cumsum()
    confirmed.loc[on_streak >= confirm_days] = "growth"
    confirmed.loc[off_streak >= confirm_days] = "defensive"

    # Keep a confirmed direction through neutral days. When the opposite
    # direction starts but has not satisfied the confirmation count, expose a
    # transition state so the history shows the observation period instead of
    # silently retaining the old direction.
    confirmed_state = confirmed.ffill()
    candidate = pd.Series(pd.NA, index=change.index, dtype="string")
    candidate.loc[on_candidate] = "growth"
    candidate.loc[off_candidate] = "defensive"
    pending_opposite = candidate.notna() & confirmed_state.notna() & candidate.ne(confirmed_state)
    state = confirmed_state.copy()
    state.loc[state.isna() | pending_opposite] = "transition"
    state = state.astype("string")
    return pd.DataFrame(
        {
            "available_assets": available.astype("Int64"),
            "risk_on_votes": risk_on,
            "risk_off_votes": risk_off,
            "consensus": consensus,
            "state": state,
        },
        index=change.index,
    )


def calculate_pair_metric(
    prices: pd.DataFrame,
    *,
    benchmark: str = "QQQ",
    defensives: Iterable[str] = DEFAULT_DEFENSIVE,
    lookbacks: Iterable[int] = (30, 35),
    threshold: float = 0.02,
    min_assets: int = 3,
    confirm_days: int = 3,
) -> pd.DataFrame:
    """Return per-asset pair changes and confirmed multi-asset states.

    `prices` must contain adjusted-close columns for the benchmark and each
    defensive asset. Missing values are preserved; no pre-listing history is
    invented. Signals are based only on observations at t and t-lookback.
    """
    defensives = tuple(dict.fromkeys(defensives))
    lookbacks = tuple(sorted(set(int(x) for x in lookbacks)))
    if not defensives:
        raise ValueError("at least one defensive asset is required")
    if not lookbacks or any(x <= 0 for x in lookbacks):
        raise ValueError("lookbacks must contain positive integers")
    if threshold < 0 or min_assets < 1 or confirm_days < 1:
        raise ValueError("invalid threshold, min_assets or confirm_days")
    _validate_prices(prices, benchmark, defensives)

    frame = prices[[benchmark, *defensives]].astype(float).copy()
    ratio = frame[list(defensives)].div(frame[benchmark], axis=0)
    output = pd.DataFrame(index=frame.index)

    for lookback in lookbacks:
        change = ratio.div(ratio.shift(lookback)) - 1.0
        change.columns = [f"pair_{ticker}_{lookback}" for ticker in defensives]
        output = output.join(change)
        summary = _classify(
            change,
            threshold=threshold,
            min_assets=min_assets,
            confirm_days=confirm_days,
        )
        summary = summary.rename(
            columns={
                "available_assets": f"available_assets_{lookback}",
                "risk_on_votes": f"risk_on_votes_{lookback}",
                "risk_off_votes": f"risk_off_votes_{lookback}",
                "consensus": f"consensus_{lookback}",
                "state": f"state_{lookback}",
            }
        )
        output = output.join(summary)
    return output


__all__ = ["DEFAULT_DEFENSIVE", "calculate_pair_metric"]
