"""Flask API and static server for the relative-strength research dashboard."""

from __future__ import annotations

from pathlib import Path
import math

import numpy as np
import pandas as pd
from flask import Flask, jsonify, request, send_from_directory

from market_data import router
from pair_metric import calculate_pair_metric


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
TICKERS = ("CGDV", "VTV", "SCHD")
BENCHMARK = "QQQ"
MIN_AVAILABLE_ASSETS = len(TICKERS)
ABSOLUTE_FILTER_TYPE = "rolling_high_drawdown"
ABSOLUTE_FILTER_WINDOW = 15
ABSOLUTE_FILTER_THRESHOLD = 0.08
ABSOLUTE_EXIT_CONFIRMATION_DAYS = 1
ABSOLUTE_REENTRY_CONFIRMATION_DAYS = 3

app = Flask(__name__, static_folder=str(STATIC), static_url_path="")


def parameters():
    try:
        lookback = int(request.args.get("lookback", 30))
        threshold = float(request.args.get("threshold", 0.015))
        confirm_days = int(request.args.get("confirm_days", 2))
    except (TypeError, ValueError) as exc:
        raise ValueError("lookback、threshold、confirm_days 必须为数字") from exc
    if lookback not in (30, 35):
        raise ValueError("lookback 必须为 30 或 35")
    if not math.isfinite(threshold) or not 0 <= threshold <= 0.5:
        raise ValueError("threshold 必须在 0 至 0.5 之间")
    if not 1 <= confirm_days <= 30:
        raise ValueError("confirm_days 必须在 1 至 30 之间")
    return lookback, threshold, confirm_days


@app.errorhandler(ValueError)
def bad_parameter(error):
    return jsonify({"error": str(error)}), 400


class MarketDataError(RuntimeError):
    def __init__(self, message, code="market_data_unavailable"):
        super().__init__(message)
        self.code = code


@app.errorhandler(MarketDataError)
def unavailable(error):
    return jsonify({"error": str(error), "code": error.code}), 503


def data_issues(prices):
    required = [BENCHMARK, *TICKERS]
    if prices.empty or any(ticker not in prices for ticker in required):
        return ["尚未获取到完整的行情数据。"]
    if (not isinstance(prices.index, pd.DatetimeIndex) or prices.index.hasnans
            or prices.index.has_duplicates or not prices.index.is_monotonic_increasing):
        return ["行情日期格式或顺序异常。"]
    issues = []
    for ticker in required:
        values = pd.to_numeric(prices[ticker], errors="coerce")
        if (prices[ticker].notna() & values.isna()).any() or not np.isfinite(values.dropna()).all() or (values <= 0).any():
            issues.append(f"{ticker} 返回了无效价格。")
        if values.notna().sum() < 40:
            issues.append(f"{ticker} 的有效历史不足 40 个交易日。")
        elif values.loc[values.first_valid_index():].isna().any():
            # Leading NaNs are valid for assets that listed later, such as CGDV.
            issues.append(f"{ticker} 存在历史缺口或最新交易日缺失。")
    latest = prices.index[-1].tz_localize(None).normalize()
    today = pd.Timestamp.now(tz="UTC").tz_localize(None).normalize()
    if latest > today:
        issues.append("行情日期晚于当前日期。")
    elif (today - latest).days > 7:
        issues.append("行情已超过 7 个自然日未更新。")
    return issues


def load_snapshot():
    """Load real prices through the provider router."""
    snapshot = router.snapshot()
    if snapshot.prices.empty or snapshot.source == "unavailable":
        raise MarketDataError("行情服务暂时不可用，请稍后重试。")
    issues = data_issues(snapshot.prices)
    if issues:
        raise MarketDataError(" ".join(issues), "market_data_invalid")
    return snapshot.prices, snapshot.source, snapshot


def load_prices() -> pd.DataFrame:
    return load_snapshot()[0]


def calculate(prices: pd.DataFrame, lookbacks=(30, 35), threshold=0.015, confirm_days=2):
    return calculate_pair_metric(
        prices,
        benchmark=BENCHMARK,
        defensives=TICKERS,
        lookbacks=lookbacks,
        threshold=threshold,
        min_assets=MIN_AVAILABLE_ASSETS,
        confirm_days=confirm_days,
    )


def _float(value):
    return None if pd.isna(value) else round(float(value), 6)


def _state_label(state: str) -> str:
    return {"growth": "成长占优", "defensive": "防御占优", "transition": "过渡观察"}.get(
        state, "数据不足"
    )


def build_overview(lookback: int = 30, threshold: float = 0.015, confirm_days: int = 2, prices=None, metrics=None):
    prices = load_prices() if prices is None else prices
    metrics = calculate(prices, lookbacks=(30, 35), threshold=threshold, confirm_days=confirm_days) if metrics is None else metrics
    latest = metrics.iloc[-1]
    # Bo describes the 30- or 35-trading-day window as an alternative view.
    # The selected window is therefore the displayed state; disagreement with
    # the other window remains visible through the parameter selector instead
    # of being silently converted into a third state.
    state = str(latest[f"state_{lookback}"])
    absolute = _absolute_guard_details(
        prices,
        metrics[f"state_{lookback}"],
    )
    absolute_current = absolute["current"]
    absolute_current["relative_state"] = state
    absolute_current["relative_state_label"] = _state_label(state)
    absolute_current["window"] = ABSOLUTE_FILTER_WINDOW
    absolute_current["threshold"] = ABSOLUTE_FILTER_THRESHOLD
    absolute_current["reentry_confirmation_days"] = ABSOLUTE_REENTRY_CONFIRMATION_DAYS
    absolute_current["label"] = (
        "绝对防守已触发" if absolute_current["triggered"] else
        "绝对防守未触发" if absolute_current["ready"] else "绝对防守数据不足"
    )
    absolute_current["next_day_action"] = (
        "下一交易日暂停相对信号对应的 QQQ 敞口" if absolute_current["triggered"] else
        "下一交易日允许执行相对信号对应的 QQQ 敞口" if absolute_current["ready"] else
        "等待至少 15 个有效收盘日"
    )
    pairs = []
    for ticker in TICKERS:
        change = latest.get(f"pair_{ticker}_{lookback}")
        pairs.append(
            {
                "ticker": ticker,
                "change": _float(change),
                "direction": "growth" if change is not None and change < -threshold else (
                    "defensive" if change is not None and change > threshold else "neutral"
                ),
            }
        )
    return {
        "date": metrics.index[-1].strftime("%Y-%m-%d"),
        "state": state,
        "state_label": _state_label(state),
        "benchmark_price": _float(prices.iloc[-1][BENCHMARK]),
        "consensus": _float(latest[f"consensus_{lookback}"]),
        "risk_on_votes": int(latest[f"risk_on_votes_{lookback}"]),
        "risk_off_votes": int(latest[f"risk_off_votes_{lookback}"]),
        "available_assets": int(latest[f"available_assets_{lookback}"]),
        "lookback": lookback,
        "threshold": threshold,
        "confirm_days": confirm_days,
        "pairs": pairs,
        "absolute_guard": absolute_current,
        "absolute_guard_events": absolute["events"][-24:],
        "data_start": prices.index[0].strftime("%Y-%m-%d"),
        "data_end": prices.index[-1].strftime("%Y-%m-%d"),
    }


def build_pair_history(lookback: int = 30, days: int = 180, prices=None):
    prices = load_prices() if prices is None else prices
    ratios = prices[list(TICKERS)].div(prices[BENCHMARK], axis=0)
    ratios = ratios.tail(days)
    baseline = ratios.iloc[0]
    points = []
    for date, row in ratios.iterrows():
        points.append(
            {
                "date": date.strftime("%Y-%m-%d"),
                "values": {ticker: _float(row[ticker] / baseline[ticker] * 100) for ticker in TICKERS},
            }
        )
    return {"lookback": lookback, "points": points}


def build_signals(lookback: int = 30, threshold: float = 0.015, confirm_days: int = 2, prices=None, metrics=None):
    prices = load_prices() if prices is None else prices
    metrics = calculate(prices, lookbacks=(lookback,), threshold=threshold, confirm_days=confirm_days) if metrics is None else metrics
    states = metrics[f"state_{lookback}"].astype(str)
    rows = []
    previous_state = None
    last_directional_state = None
    for date, current in states.items():
        row = metrics.loc[date]
        if int(row[f"available_assets_{lookback}"]) < MIN_AVAILABLE_ASSETS:
            continue
        # A confirmed direction is intentionally carried through neutral days.
        # When an opposite candidate starts, the model exposes transition; if
        # that candidate then fades before confirmation, the state returns to
        # the last confirmed direction. That return is not a new signal and
        # must not be rendered as one with the day's opposite votes.
        is_new_transition = current == "transition" and previous_state != "transition"
        is_new_direction = current in {"growth", "defensive"} and current != last_directional_state
        if not (is_new_transition or is_new_direction):
            previous_state = current
            continue
        rows.append(
            {
                "date": date.strftime("%Y-%m-%d"),
                "state": current,
                "state_label": _state_label(current),
                "consensus": _float(row[f"consensus_{lookback}"]),
                "risk_on_votes": int(row[f"risk_on_votes_{lookback}"]),
                "risk_off_votes": int(row[f"risk_off_votes_{lookback}"]),
            }
        )
        if current in {"growth", "defensive"}:
            last_directional_state = current
        previous_state = current
    return {"lookback": lookback, "signals": rows}


def _backtest_start_position(prices: pd.DataFrame, lookback: int) -> int:
    required = [BENCHMARK, *TICKERS]
    complete = prices[required].dropna()
    if complete.empty:
        raise MarketDataError("三资产共同历史不足，无法执行公平回测。", "market_data_invalid")
    first_complete = prices.index.get_loc(complete.index[0])
    start_position = first_complete + lookback
    if start_position >= len(prices):
        raise MarketDataError("三资产共同历史不足以覆盖观察窗口。", "market_data_invalid")
    return int(start_position)


def _drawdown_details(equity: pd.Series) -> dict:
    drawdown = equity / equity.cummax() - 1
    trough = drawdown.idxmin()
    peak = equity.loc[:trough].idxmax()
    return {
        "max_drawdown": _float(drawdown.min()),
        "drawdown_peak_date": peak.strftime("%Y-%m-%d"),
        "drawdown_trough_date": trough.strftime("%Y-%m-%d"),
    }


def _performance_stats(equity: pd.Series, daily_returns: pd.Series, years: float) -> dict:
    returns = daily_returns.dropna()
    volatility = returns.std(ddof=1) * math.sqrt(252) if len(returns) > 1 else 0.0
    sharpe = (returns.mean() / returns.std(ddof=1) * math.sqrt(252)) if len(returns) > 1 and returns.std(ddof=1) else 0.0
    return {
        "total_return": _float(equity.iloc[-1] - 1),
        "annualized_return": _float(equity.iloc[-1] ** (1 / years) - 1),
        "volatility": _float(volatility),
        "sharpe": _float(sharpe),
        **_drawdown_details(equity),
    }


def _absolute_guard_series(
    prices: pd.DataFrame,
    *,
    window: int = ABSOLUTE_FILTER_WINDOW,
    drawdown_threshold: float = ABSOLUTE_FILTER_THRESHOLD,
    exit_confirmation_days: int = ABSOLUTE_EXIT_CONFIRMATION_DAYS,
    reentry_confirmation_days: int = ABSOLUTE_REENTRY_CONFIRMATION_DAYS,
) -> pd.Series:
    """Return the close-confirmed absolute risk guard for each trading day.

    The guard exits after the first close at or below the rolling-high drawdown
    threshold. Re-entry is deliberately slower: QQQ must satisfy the recovery
    condition for ``reentry_confirmation_days`` consecutive closes. The series
    is still shifted by one trading day in ``build_backtest`` before it affects
    returns, so no same-close information leaks into the simulated return.
    """
    if window < 2 or not 0 < drawdown_threshold < 1:
        raise ValueError("absolute filter window and threshold are invalid")
    if exit_confirmation_days < 1 or reentry_confirmation_days < 1:
        raise ValueError("absolute filter confirmation days must be positive")
    close = pd.to_numeric(prices[BENCHMARK], errors="coerce").astype(float)
    rolling_high = close.rolling(window, min_periods=window).max()
    eligible = close >= rolling_high * (1.0 - drawdown_threshold)
    guard = pd.Series(False, index=close.index, dtype=bool)
    active = False
    exit_streak = 0
    reentry_streak = 0
    for date, meets_reentry in eligible.items():
        if pd.isna(meets_reentry):
            meets_reentry = False
        if not bool(meets_reentry):
            exit_streak += 1
            reentry_streak = 0
            if exit_streak >= exit_confirmation_days:
                active = False
        elif not active:
            exit_streak = 0
            reentry_streak += 1
            if reentry_streak >= reentry_confirmation_days:
                active = True
        else:
            exit_streak = 0
            reentry_streak = reentry_confirmation_days
        guard.loc[date] = active
    return guard


def _absolute_guard_details(
    prices: pd.DataFrame,
    states: pd.Series | None = None,
    *,
    window: int = ABSOLUTE_FILTER_WINDOW,
    drawdown_threshold: float = ABSOLUTE_FILTER_THRESHOLD,
    exit_confirmation_days: int = ABSOLUTE_EXIT_CONFIRMATION_DAYS,
    reentry_confirmation_days: int = ABSOLUTE_REENTRY_CONFIRMATION_DAYS,
) -> dict:
    """Build the observable absolute-defense state and its close-confirmed events.

    ``guard`` is the state that can be used on the next trading day.  A failed
    close turns it off after the exit confirmation rule; an eligible close can
    turn it back on only after the recovery streak is complete.  Event labels
    carry the relative state so the UI can explain the two layers separately.
    """
    if window < 2 or not 0 < drawdown_threshold < 1:
        raise ValueError("absolute filter window and threshold are invalid")
    if exit_confirmation_days < 1 or reentry_confirmation_days < 1:
        raise ValueError("absolute filter confirmation days must be positive")
    close = pd.to_numeric(prices[BENCHMARK], errors="coerce").astype(float)
    rolling_high = close.rolling(window, min_periods=window).max()
    ready = rolling_high.notna() & close.notna()
    eligible = ready & (close >= rolling_high * (1.0 - drawdown_threshold))
    guard = pd.Series(False, index=close.index, dtype=bool)
    recovery_streak = pd.Series(0, index=close.index, dtype=int)
    events = []
    active = False
    exit_streak = 0
    reentry_streak = 0
    episode_notifiable = False
    has_triggered = False
    states = states.reindex(close.index).astype("string") if states is not None else None
    dates = list(close.index)
    for position, date in enumerate(dates):
        qualifies = bool(eligible.loc[date])
        if not qualifies:
            exit_streak += 1
            reentry_streak = 0
            if active and exit_streak >= exit_confirmation_days:
                active = False
                state = str(states.loc[date]) if states is not None and pd.notna(states.loc[date]) else None
                episode_notifiable = state in {"growth", "transition"}
                has_triggered = True
                events.append(
                    {
                        "type": "triggered",
                        "date": date.strftime("%Y-%m-%d"),
                        "relative_state": state,
                        "relative_state_label": _state_label(state) if state else "数据不足",
                        "drawdown": _float(close.loc[date] / rolling_high.loc[date] - 1) if pd.notna(rolling_high.loc[date]) else None,
                        "execution_date": dates[position + 1].strftime("%Y-%m-%d") if position + 1 < len(dates) else None,
                        "notifiable": episode_notifiable,
                    }
                )
        elif not active:
            exit_streak = 0
            reentry_streak += 1
            if reentry_streak >= reentry_confirmation_days:
                active = True
                state = str(states.loc[date]) if states is not None and pd.notna(states.loc[date]) else None
                if has_triggered:
                    events.append(
                        {
                            "type": "recovered",
                            "date": date.strftime("%Y-%m-%d"),
                            "relative_state": state,
                            "relative_state_label": _state_label(state) if state else "数据不足",
                            "drawdown": _float(close.loc[date] / rolling_high.loc[date] - 1) if pd.notna(rolling_high.loc[date]) else None,
                            "execution_date": dates[position + 1].strftime("%Y-%m-%d") if position + 1 < len(dates) else None,
                            "recovery_streak": reentry_streak,
                            "relative_exposure": {"growth": 1.0, "defensive": 0.0, "transition": 0.5}.get(state, 0.0),
                            "notifiable": episode_notifiable,
                        }
                    )
                    has_triggered = False
                episode_notifiable = False
        else:
            exit_streak = 0
            reentry_streak = reentry_confirmation_days
        guard.loc[date] = active
        recovery_streak.loc[date] = reentry_streak if not active and qualifies else 0
    latest = dates[-1]
    latest_high = rolling_high.loc[latest]
    latest_drawdown = _float(close.loc[latest] / latest_high - 1) if pd.notna(latest_high) else None
    latest_event = events[-1] if events and events[-1]["date"] == latest.strftime("%Y-%m-%d") else None
    return {
        "guard": guard,
        "ready": ready,
        "drawdown": close.div(rolling_high).sub(1).where(ready),
        "recovery_streak": recovery_streak,
        "events": events,
        "current": {
            "ready": bool(ready.loc[latest]),
            "active": bool(guard.loc[latest]),
            "allows_qqq": bool(guard.loc[latest]),
            "triggered": bool(ready.loc[latest]) and not bool(guard.loc[latest]),
            "date": latest.strftime("%Y-%m-%d"),
            "drawdown": latest_drawdown,
            "recovery_streak": int(recovery_streak.loc[latest]),
            "event": latest_event,
        },
    }


def build_backtest(lookback: int = 30, threshold: float = 0.015, confirm_days: int = 2, prices=None, metrics=None):
    prices = load_prices() if prices is None else prices
    metrics = calculate(prices, lookbacks=(lookback,), threshold=threshold, confirm_days=confirm_days) if metrics is None else metrics
    states = metrics[f"state_{lookback}"].astype("string").fillna("transition")
    qqq_returns = prices[BENCHMARK].pct_change().fillna(0)
    start_position = _backtest_start_position(prices, lookback)
    start_date = prices.index[start_position]

    # Signals and the absolute filter are known after the close and are both
    # applied on the next trading day. The absolute filter is a short-horizon
    # rolling-high drawdown guard: it exits on the first close that is 8% below
    # the recent 15-session high, then requires three qualifying closes before
    # re-entry. This is earlier than a 200-day moving-average break while the
    # delayed re-entry avoids immediate whipsaw re-entry.
    signal_weights = states.map({"growth": 1.0, "defensive": 0.0, "transition": 0.5}).shift(1).fillna(0.0)
    absolute_details = _absolute_guard_details(prices, states)
    absolute_guard_state = absolute_details["guard"]
    absolute_guard = absolute_guard_state.shift(1).fillna(False)
    protected_weights = signal_weights.where(absolute_guard, 0.0)

    # Start both series at the same close after the common three-asset
    # observation window. The first plotted day is a neutral base point.
    signal_returns = signal_weights * qqq_returns
    strategy_returns = protected_weights * qqq_returns
    benchmark_returns = qqq_returns.copy()
    signal_returns.iloc[: start_position + 1] = 0.0
    strategy_returns.iloc[: start_position + 1] = 0.0
    benchmark_returns.iloc[: start_position + 1] = 0.0

    signal_equity = (1 + signal_returns).cumprod()
    strategy_equity = (1 + strategy_returns).cumprod()
    benchmark_equity = (1 + benchmark_returns).cumprod()
    plotted_signal = signal_equity.loc[start_date:]
    plotted_strategy = strategy_equity.loc[start_date:]
    plotted_benchmark = benchmark_equity.loc[start_date:]
    years = max((prices.index[-1] - start_date).days / 365.25, 1 / 365.25)
    active = states.ne(states.shift(1)) & states.isin(["growth", "defensive"])
    active.iloc[:start_position] = False
    filter_changes = int(absolute_guard.loc[start_date:].astype(int).diff().abs().fillna(0).sum())
    # Return the complete history so the dashboard can show the same period as
    # the summary instead of silently truncating the curve to 260 days.
    points = []
    for date in plotted_strategy.index:
        points.append(
            {
                "date": date.strftime("%Y-%m-%d"),
                "strategy": _float(plotted_strategy.loc[date] * 100),
                "signal_only": _float(plotted_signal.loc[date] * 100),
                "benchmark": _float(plotted_benchmark.loc[date] * 100),
            }
        )
    strategy_stats = _performance_stats(plotted_strategy, strategy_returns.loc[start_date:].iloc[1:], years)
    signal_stats = _performance_stats(plotted_signal, signal_returns.loc[start_date:].iloc[1:], years)
    benchmark_stats = _performance_stats(plotted_benchmark, benchmark_returns.loc[start_date:].iloc[1:], years)
    return {
        "lookback": lookback,
        "period_start": start_date.strftime("%Y-%m-%d"),
        "period_end": prices.index[-1].strftime("%Y-%m-%d"),
        "trading_days": int(len(plotted_strategy)),
        "minimum_assets": MIN_AVAILABLE_ASSETS,
        "absolute_filter": "QQQ 从近 15 日高点回撤不超过 8%；退出立即生效，恢复需连续 3 个收盘日确认",
        "absolute_filter_type": ABSOLUTE_FILTER_TYPE,
        "absolute_filter_window": ABSOLUTE_FILTER_WINDOW,
        "absolute_filter_threshold": ABSOLUTE_FILTER_THRESHOLD,
        "exit_confirmation_days": ABSOLUTE_EXIT_CONFIRMATION_DAYS,
        "reentry_confirmation_days": ABSOLUTE_REENTRY_CONFIRMATION_DAYS,
        "total_return": strategy_stats["total_return"],
        "annualized_return": strategy_stats["annualized_return"],
        "benchmark_return": benchmark_stats["total_return"],
        "benchmark_annualized_return": benchmark_stats["annualized_return"],
        "max_drawdown": strategy_stats["max_drawdown"],
        "benchmark_max_drawdown": benchmark_stats["max_drawdown"],
        "volatility": strategy_stats["volatility"],
        "benchmark_volatility": benchmark_stats["volatility"],
        "sharpe": strategy_stats["sharpe"],
        "benchmark_sharpe": benchmark_stats["sharpe"],
        "signal_only_return": signal_stats["total_return"],
        "signal_only_annualized_return": signal_stats["annualized_return"],
        "signal_only_max_drawdown": signal_stats["max_drawdown"],
        "signal_only_sharpe": signal_stats["sharpe"],
        "drawdown_peak_date": strategy_stats["drawdown_peak_date"],
        "drawdown_trough_date": strategy_stats["drawdown_trough_date"],
        "benchmark_drawdown_peak_date": benchmark_stats["drawdown_peak_date"],
        "benchmark_drawdown_trough_date": benchmark_stats["drawdown_trough_date"],
        "signal_only_exposure": _float(signal_weights.loc[start_date:].mean()),
        "strategy_exposure": _float(protected_weights.loc[start_date:].mean()),
        "absolute_guard_active": _float(absolute_guard.loc[start_date:].mean()),
        "filter_changes": filter_changes,
        "absolute_guard_events": absolute_details["events"][-24:],
        "signal_changes": int(active.sum()),
        "points": points,
    }


@app.get("/")
def index():
    return send_from_directory(STATIC, "index.html")


@app.get("/api/overview")
def overview():
    lookback, threshold, confirm_days = parameters()
    return jsonify(build_overview(lookback, threshold, confirm_days))


@app.get("/api/dashboard")
def dashboard():
    lookback, threshold, confirm_days = parameters()
    prices, _, snapshot = load_snapshot()
    metrics = calculate(prices, lookbacks=(30, 35), threshold=threshold, confirm_days=confirm_days)
    health = {
        "source": snapshot.source,
        "is_live": True,
        "available": True,
        "issues": [],
        "fetched_at": snapshot.fetched_at,
        "configured_providers": [provider.name for provider in router.providers],
        "provider_errors": snapshot.provider_errors if snapshot else {},
        "last_updated": str(prices.index[-1])[:10],
        "rows": int(len(prices)),
        "assets": [
            {
                "ticker": ticker,
                "last_date": str(prices[ticker].last_valid_index())[:10] if prices[ticker].last_valid_index() is not None else None,
                "missing_values": int(prices[ticker].isna().sum()),
            }
            for ticker in [BENCHMARK, *TICKERS]
        ],
    }
    return jsonify({
        "overview": build_overview(lookback, threshold, confirm_days, prices=prices, metrics=metrics),
        "pairs": {"lookback": lookback, **build_pair_history(lookback, prices=prices)},
        "signals": build_signals(lookback, threshold, confirm_days, prices=prices, metrics=metrics),
        "backtest": build_backtest(lookback, threshold, confirm_days, prices=prices, metrics=metrics),
        "health": health,
    })


@app.get("/api/pairs")
def pairs():
    lookback, _, _ = parameters()
    return jsonify(build_pair_history(lookback))


@app.get("/api/signals")
def signals():
    lookback, threshold, confirm_days = parameters()
    return jsonify(build_signals(lookback, threshold, confirm_days))


@app.get("/api/backtest")
def backtest():
    lookback, threshold, confirm_days = parameters()
    return jsonify(build_backtest(lookback, threshold, confirm_days))


@app.get("/api/data-health")
def data_health():
    snapshot = router.snapshot()
    prices = snapshot.prices
    issues = data_issues(prices)
    available = not issues and snapshot.source != "unavailable"
    required = [BENCHMARK, *TICKERS]
    return jsonify(
        {
            "source": snapshot.source,
            "is_live": available,
            "available": available,
            "issues": issues,
            "fetched_at": snapshot.fetched_at,
            "configured_providers": [provider.name for provider in router.providers],
            "provider_errors": snapshot.provider_errors if snapshot else {},
            "last_updated": str(prices.index[-1])[:10] if not prices.empty else None,
            "rows": int(len(prices)),
            "assets": [
                {
                    "ticker": ticker,
                    "last_date": str(prices[ticker].last_valid_index())[:10] if prices[ticker].last_valid_index() is not None else None,
                    "missing_values": int(prices[ticker].isna().sum()),
                }
                for ticker in required
                if ticker in prices
            ],
        }
    )


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False)
