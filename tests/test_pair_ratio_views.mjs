import assert from "node:assert/strict";
import { calculateMetric, overview, pairHistory } from "../worker.js";

const days = Array.from({ length: 32 }, (_, index) => new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10));
const series = (start, end) => new Map(days.map((day, index) => [day, index === days.length - 1 ? end : start]));
const prices = {
  QQQ: series(100, 110),
  CGDV: series(50, 50),
  VTV: series(80, 80),
  SCHD: series(40, 40),
};
const data = { prices };
const history = pairHistory(data, 32).points;
const last = history.at(-1);

assert.equal(history[0].values.CGDV, 100);
assert.equal(history[0].absolute_values.CGDV, 100);
assert.equal(history[0].absolute_values.QQQ, 100);
assert.equal(last.absolute_values.CGDV, 100, "unchanged ETF price index");
assert.equal(last.absolute_values.QQQ, 110, "QQQ price index rises");
assert.ok(Math.abs(last.raw_ratios.CGDV - 50 / 110) < 1e-6);
assert.ok(Math.abs(last.values.CGDV - (100 / 110) * 100) < 1e-5, "relative index falls while ETF price stays flat");
assert.ok(Math.abs(last.window_values.CGDV - (100 / 110 - 1) * 100) < 1e-5, "zero-based window series follows the same ratio");

const metric = calculateMetric(prices, [30], 0.015, 1);
const latest = overview(data, metric, { lookback: 30, threshold: 0.015, confirmDays: 1 });
const pair = latest.pairs.find((item) => item.ticker === "CGDV");
assert.equal(pair.asset_price, 50);
assert.ok(Math.abs(pair.ratio - last.raw_ratios.CGDV) < 1e-6);
assert.ok(Math.abs(pair.change - (last.values.CGDV / history[1].values.CGDV - 1)) < 1e-5);
assert.ok(Math.abs(pair.change * 100 - last.window_values.CGDV) < 1e-5, "latest window chart agrees with signal input");
assert.equal(pair.direction, "growth");

console.log("Pair ratio, price index and signal window use the same prices.");
