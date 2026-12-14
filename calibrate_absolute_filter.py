"""Re-run the absolute-filter comparison on the live provider snapshot.

The script intentionally evaluates every guard at the close and shifts the
guard one trading day before applying returns. It is a research aid only: it
does not write prices, place orders, or use demo data.
"""

from __future__ import annotations

import math

import pandas as pd

import app


SEGMENTS = (
    ("2022-04-07", "2023-06-30"),
    ("2023-07-01", "2024-06-30"),
    ("2024-07-01", "2025-06-30"),
    ("2025-07-01", "2026-09-28"),
)
CANDIDATES = (
    (10, 0.08, 5),
    (15, 0.08, 3),
    (20, 0.07, 3),
    (40, 0.10, 3),
    (126, 0.12, 3),
    (189, 0.15, 3),
    (252, 0.12, 3),
)


def _stats(returns: pd.Series, start: pd.Timestamp, end: pd.Timestamp) -> dict:
    series = returns.loc[start:end]
    equity = (1 + series).cumprod()
    equity = equity / equity.iloc[0]
    drawdown = equity / equity.cummax() - 1
    usable = series.iloc[1:]
    deviation = usable.std(ddof=1)
    return {
        "return": float(equity.iloc[-1] - 1),
        "max_drawdown": float(drawdown.min()),
        "sharpe": float(usable.mean() / deviation * math.sqrt(252)) if deviation else 0.0,
    }


def evaluate(prices: pd.DataFrame, metric: pd.DataFrame, window: int, threshold: float, reentry_days: int) -> dict:
    lookback = 30
    start_position = app._backtest_start_position(prices, lookback)
    start = prices.index[start_position]
    states = metric[f"state_{lookback}"].astype("string").fillna("transition")
    weights = states.map({"growth": 1.0, "defensive": 0.0, "transition": 0.5}).shift(1).fillna(0.0)
    guard = app._absolute_guard_series(
        prices,
        window=window,
        drawdown_threshold=threshold,
        reentry_confirmation_days=reentry_days,
    ).shift(1).fillna(False)
    returns = weights.where(guard, 0.0) * prices[app.BENCHMARK].pct_change().fillna(0.0)
    returns.iloc[: start_position + 1] = 0.0
    whole = _stats(returns, start, prices.index[-1])
    segments = [_stats(returns, pd.Timestamp(a), pd.Timestamp(b)) for a, b in SEGMENTS]
    return {
        "window": window,
        "threshold": threshold,
        "reentry_days": reentry_days,
        "return": whole["return"],
        "max_drawdown": whole["max_drawdown"],
        "sharpe": whole["sharpe"],
        "filter_changes": int(guard.loc[start:].astype(int).diff().abs().fillna(0).sum()),
        "segments": segments,
    }


def main() -> None:
    prices = app.load_prices()
    metric = app.calculate(prices, lookbacks=(30,), threshold=0.015, confirm_days=2)
    results = [evaluate(prices, metric, *candidate) for candidate in CANDIDATES]
    results.sort(key=lambda row: (row["sharpe"], row["return"]), reverse=True)
    print(f"真实数据：{prices.index[0].date()} 至 {prices.index[-1].date()}")
    print("窗口  回撤阈值  恢复确认  累计收益  最大回撤  Sharpe  过滤切换")
    for row in results:
        print(
            f"{row['window']:>4}  {row['threshold']:>7.1%}  {row['reentry_days']:>6}  "
            f"{row['return']:>7.1%}  {row['max_drawdown']:>7.1%}  "
            f"{row['sharpe']:>6.2f}  {row['filter_changes']:>6}"
        )
    chosen = next(row for row in results if (row["window"], row["threshold"], row["reentry_days"]) == (15, 0.08, 3))
    print("\n选定规则：15 日高点、8% 回撤退出、恢复连续 3 个收盘日")
    for (start, end), segment in zip(SEGMENTS, chosen["segments"]):
        print(f"{start} 至 {end}: 收益 {segment['return']:.1%}，最大回撤 {segment['max_drawdown']:.1%}，Sharpe {segment['sharpe']:.2f}")


if __name__ == "__main__":
    main()
