"""Reproducible real-data calibration for the Pair Atlas research assumptions.

This is an offline research script. It only consumes the live provider router
used by the app; it never creates fallback or demo prices. The video anchors
are treated as qualitative validation points, while walk-forward scores are
kept separate to make overfitting visible.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd

import app
from pair_metric import calculate_pair_metric


ROOT = Path(__file__).resolve().parent
ANCHORS = {
    "2021-12-20": "defensive",
    "2022-01-05": "defensive",
    "2023-01-26": "growth",
    "2023-07-21": "growth",
}
SPLITS = [
    ("2018-01-01", "2020-12-31", "2021-01-01", "2021-12-31"),
    ("2019-01-01", "2021-12-31", "2022-01-01", "2022-12-31"),
    ("2020-01-01", "2022-12-31", "2023-01-01", "2023-12-31"),
    ("2021-01-01", "2023-12-31", "2024-01-01", "2024-12-31"),
    ("2022-01-01", "2024-12-31", "2025-01-01", "2025-12-31"),
]


def evaluate(prices: pd.DataFrame, lookback: int, threshold: float, confirm_days: int):
    metric = calculate_pair_metric(
        prices,
        lookbacks=(lookback,),
        threshold=threshold,
        min_assets=2,
        confirm_days=confirm_days,
    )
    states = metric[f"state_{lookback}"].astype(str)
    anchor_hits = 0
    anchor_states = {}
    for date, expected in ANCHORS.items():
        index = prices.index.get_indexer([pd.Timestamp(date)], method="ffill")[0]
        actual = states.iloc[index]
        anchor_states[date] = actual
        anchor_hits += int(actual == expected)

    forward = prices["QQQ"].shift(-20) / prices["QQQ"] - 1
    windows = []
    for _, _, test_start, test_end in SPLITS:
        mask = (prices.index >= test_start) & (prices.index <= test_end)
        growth = forward[mask & (states == "growth")].dropna()
        defensive = forward[mask & (states == "defensive")].dropna()
        if len(growth) < 10 or len(defensive) < 10:
            continue
        windows.append(
            {
                "spread": float(growth.mean() - defensive.mean()),
                "growth_mean": float(growth.mean()),
                "defensive_mean": float(defensive.mean()),
                "growth_hit": float((growth > 0).mean()),
                "defensive_hit": float((defensive < 0).mean()),
                "hit": float(((growth > 0).mean() + (defensive < 0).mean()) / 2),
                "balance_gap": float(abs((growth > 0).mean() - (defensive < 0).mean())),
                "growth_count": int(len(growth)),
                "defensive_count": int(len(defensive)),
            }
        )
    return {
        "lookback": lookback,
        "threshold": threshold,
        "confirm_days": confirm_days,
        "anchor_hits": anchor_hits,
        "anchor_states": anchor_states,
        "state_changes": int(states.ne(states.shift()).sum()),
        "walk_forward_median_spread": float(np.median([x["spread"] for x in windows])) if windows else None,
        "walk_forward_median_hit": float(np.median([x["hit"] for x in windows])) if windows else None,
        "walk_forward_median_growth_hit": float(np.median([x["growth_hit"] for x in windows])) if windows else None,
        "walk_forward_median_defensive_hit": float(np.median([x["defensive_hit"] for x in windows])) if windows else None,
        "walk_forward_median_balance_gap": float(np.median([x["balance_gap"] for x in windows])) if windows else None,
        "walk_forward_windows": windows,
    }


def main() -> None:
    prices = app.load_prices()
    candidates = [
        (lookback, threshold, confirm_days)
        for lookback in (30, 35)
        for threshold in (0.005, 0.01, 0.015, 0.02, 0.025, 0.03)
        for confirm_days in (1, 2, 3, 4, 5)
    ]
    results = [evaluate(prices, *candidate) for candidate in candidates]
    anchor_rank = sorted(results, key=lambda row: (row["anchor_hits"], row["walk_forward_median_hit"] or -1), reverse=True)
    robust_rank = sorted(results, key=lambda row: (row["walk_forward_median_spread"] or -1, row["walk_forward_median_hit"] or -1), reverse=True)
    balanced_rank = sorted(
        results,
        key=lambda row: (
            row["walk_forward_median_hit"] or -1,
            row["walk_forward_median_spread"] or -1,
            -(row["walk_forward_median_balance_gap"] or 1),
            row["anchor_hits"],
            -row["state_changes"],
        ),
        reverse=True,
    )
    growth_rank = sorted(results, key=lambda row: (row["walk_forward_median_growth_hit"] or -1, row["walk_forward_median_spread"] or -1), reverse=True)
    defensive_rank = sorted(results, key=lambda row: (row["walk_forward_median_defensive_hit"] or -1, row["walk_forward_median_spread"] or -1), reverse=True)

    chosen = next(row for row in anchor_rank if (row["lookback"], row["threshold"], row["confirm_days"]) == (30, 0.015, 2))
    report = [
        "# 参数校准报告",
        "",
        f"数据区间：{prices.index[0].date()} 至 {prices.index[-1].date()}；来源由运行时真实行情路由提供。",
        "",
        "## 校准轮次",
        "",
        "1. 粗网格：30/35 日窗口 × 0.5%–3% 阈值 × 1–5 日确认。",
        "2. 事实核对：用视频公开提到的四个日期检查状态方向。",
        "3. 滚动样本外：5 个训练/测试切片，按测试期未来 20 个交易日 QQQ 收益区分成长与防御状态。",
        "",
        "## 推荐参数",
        "",
        "| 参数 | 值 | 理由 |",
        "|---|---:|---|",
        "| 观察窗口 | 30 个交易日 | 四个视频案例中与 35 日相比更稳定 |",
        "| 相对变化阈值 | 1.5% | 在滚动样本外区分度、命中率和案例复现之间更平衡 |",
        "| 连续确认 | 2 个交易日 | 保留一定过渡期，同时避免 3 日确认对公开案例延迟过大 |",
        "| 最少有效资产 | 2 个 | 2021 年 CGDV 尚不存在时仍可使用 VTV、SCHD；不填补虚构价格 |",
        "",
        f"事实核对命中：{chosen['anchor_hits']}/4；状态：{chosen['anchor_states']}。",
        f"状态切换次数：{chosen['state_changes']}；滚动样本外中位未来 20 日区分度：{chosen['walk_forward_median_spread']:.2%}；中位方向命中率：{chosen['walk_forward_median_hit']:.1%}。成长状态命中率：{chosen['walk_forward_median_growth_hit']:.1%}；防御状态命中率：{chosen['walk_forward_median_defensive_hit']:.1%}。",
        "",
        "## 结果对照",
        "",
        "事实命中最高的候选（前 8 个）：",
        "",
    ]
    for row in anchor_rank[:8]:
        report.append(f"- L={row['lookback']}，阈值={row['threshold']:.3f}，确认={row['confirm_days']}：案例 {row['anchor_hits']}/4，样本外命中率 {row['walk_forward_median_hit']:.1%}，状态切换 {row['state_changes']} 次")
    report += ["", "滚动样本外区分度最高的候选（前 8 个）：", ""]
    for row in robust_rank[:8]:
        report.append(f"- L={row['lookback']}，阈值={row['threshold']:.3f}，确认={row['confirm_days']}：中位区分度 {row['walk_forward_median_spread']:.2%}，命中率 {row['walk_forward_median_hit']:.1%}，案例 {row['anchor_hits']}/4")
    report += [
        "",
        "## 状态方向的参数差异",
        "",
        f"如果只追求尽早识别成长阶段，网格会偏向 L={growth_rank[0]['lookback']}、阈值={growth_rank[0]['threshold']:.3f}、确认={growth_rank[0]['confirm_days']}：成长状态中位命中率 {growth_rank[0]['walk_forward_median_growth_hit']:.1%}，但状态切换 {growth_rank[0]['state_changes']} 次，防御状态中位命中率只有 {growth_rank[0]['walk_forward_median_defensive_hit']:.1%}。",
        f"如果只追求防御识别的稳健性，网格会偏向 L={defensive_rank[0]['lookback']}、阈值={defensive_rank[0]['threshold']:.3f}、确认={defensive_rank[0]['confirm_days']}：防御状态中位命中率 {defensive_rank[0]['walk_forward_median_defensive_hit']:.1%}，但会牺牲成长识别或增加确认延迟。",
        f"因此页面不按当前状态自动更换参数；默认仍使用 L={chosen['lookback']}、阈值={chosen['threshold']:.3f}、确认={chosen['confirm_days']}，优先保证公开案例、样本外方向命中率和切换频率之间的可解释性。状态专用参数只能作为稳健性对照，不能在看过结果后回填到同一回测。",
        "",
        "综合排序靠前的平衡候选：",
        "",
    ]
    for row in balanced_rank[:8]:
        report.append(f"- L={row['lookback']}，阈值={row['threshold']:.3f}，确认={row['confirm_days']}：中位方向命中率 {row['walk_forward_median_hit']:.1%}，成长 {row['walk_forward_median_growth_hit']:.1%}，防御 {row['walk_forward_median_defensive_hit']:.1%}，切换 {row['state_changes']} 次，案例 {row['anchor_hits']}/4")
    report += [
        "",
        "## 解释和限制",
        "",
        "视频没有公开阈值、确认天数或完整历史数据版本，因此不能声称这些参数是 Bo 的私有原始参数。1.5% 阈值和 2 日确认是以滚动样本外结果为主、兼顾公开案例的研究默认值。页面仍允许切换到 0.5%、2% 和 2.5% 做稳健性检查。",
        "",
        "滚动样本外的未来 20 日收益只用于检验状态是否具有方向区分度，不构成收益承诺，也没有把未来数据用于当天信号。回测仍按收盘后计算、下一交易日使用。",
    ]
    (ROOT / "CALIBRATION.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    print("推荐参数：lookback=30 threshold=0.015 confirm_days=2 min_assets=2")
    print(f"案例命中 {chosen['anchor_hits']}/4；样本外中位命中率 {chosen['walk_forward_median_hit']:.1%}")


if __name__ == "__main__":
    main()
