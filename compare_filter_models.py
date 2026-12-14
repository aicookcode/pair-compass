"""Compare the live rolling-drawdown guard with moving-average guards.

Research-only calibration. Uses the same real provider snapshot and next-day
execution convention as the dashboard; it does not write data or place trades.
"""

from __future__ import annotations

import math

import pandas as pd

import app


def confirmed_guard(condition: pd.Series, exit_days: int = 1, reentry_days: int = 3) -> pd.Series:
    guard = pd.Series(False, index=condition.index, dtype=bool)
    active = False
    fail_streak = 0
    pass_streak = 0
    for date, passed in condition.items():
        passed = bool(passed) if pd.notna(passed) else False
        if passed:
            fail_streak = 0
            if not active:
                pass_streak += 1
                if pass_streak >= reentry_days:
                    active = True
            else:
                pass_streak = reentry_days
        else:
            pass_streak = 0
            fail_streak += 1
            if fail_streak >= exit_days:
                active = False
        guard.loc[date] = active
    return guard


def stats(returns: pd.Series, start: pd.Timestamp) -> dict:
    series = returns.loc[start:]
    equity = (1 + series).cumprod()
    drawdown = equity / equity.cummax() - 1
    usable = series.iloc[1:]
    deviation = usable.std(ddof=1)
    years = max((series.index[-1] - start).days / 365.25, 1 / 365.25)
    return {
        "return": float(equity.iloc[-1] - 1),
        "annualized": float(equity.iloc[-1] ** (1 / years) - 1),
        "drawdown": float(drawdown.min()),
        "sharpe": float(usable.mean() / deviation * math.sqrt(252)) if deviation else 0.0,
        "exposure": float(series.ne(0).mean()),
    }


def main() -> None:
    prices = app.load_prices()
    metric = app.calculate(prices, lookbacks=(30,), threshold=0.015, confirm_days=2)
    start_position = app._backtest_start_position(prices, 30)
    start = prices.index[start_position]
    states = metric["state_30"].astype("string").fillna("transition")
    signal_weights = states.map({"growth": 1.0, "defensive": 0.0, "transition": 0.5}).shift(1).fillna(0.0)
    qqq_returns = prices[app.BENCHMARK].pct_change().fillna(0.0)

    close = prices[app.BENCHMARK].astype(float)
    sma50 = close.rolling(50, min_periods=50).mean()
    sma200 = close.rolling(200, min_periods=200).mean()
    high15 = close.rolling(15, min_periods=15).max()
    guards = {
        "15D high / -8%": app._absolute_guard_series(prices),
        "MA50": confirmed_guard(close >= sma50),
        "MA200": confirmed_guard(close >= sma200),
        "MA50+MA200": confirmed_guard((close >= sma200) & (sma50 >= sma200)),
    }

    print(f"真实数据：{prices.index[0].date()} 至 {prices.index[-1].date()}")
    print(f"正式回测：{start.date()} 至 {prices.index[-1].date()}，信号 30D / 1.5% / 2D，全部下一交易日执行")
    print("规则                 累计收益  年化收益  最大回撤  Sharpe  有效敞口  切换")
    for name, guard_state in guards.items():
        weights = signal_weights.where(guard_state.shift(1).fillna(False), 0.0)
        returns = weights * qqq_returns
        returns.iloc[: start_position + 1] = 0.0
        result = stats(returns, start)
        changes = int(guard_state.loc[start:].astype(int).diff().abs().fillna(0).sum())
        print(
            f"{name:<20} {result['return']:>8.1%} {result['annualized']:>8.1%} "
            f"{result['drawdown']:>8.1%} {result['sharpe']:>7.2f} {result['exposure']:>8.1%} {changes:>4}"
        )

    print("\n分段累计收益（同一信号与下一日执行口径）")
    segments = (("2022-04-07", "2023-06-30"), ("2023-07-01", "2024-06-30"), ("2024-07-01", "2025-06-30"), ("2025-07-01", "2026-09-29"))
    for name, guard_state in guards.items():
        weights = signal_weights.where(guard_state.shift(1).fillna(False), 0.0)
        returns = weights * qqq_returns
        returns.iloc[: start_position + 1] = 0.0
        values = []
        for left, right in segments:
            chunk = returns.loc[pd.Timestamp(left):pd.Timestamp(right)]
            values.append((1 + chunk).prod() - 1)
        print(f"{name:<20} " + "  ".join(f"{value:>7.1%}" for value in values))


if __name__ == "__main__":
    main()
