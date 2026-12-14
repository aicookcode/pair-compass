import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { calculateMetric, overview, verificationPayload, sensitivityPayload, recordForwardObservation, forwardObservations } from "../worker.js";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(await readFile(new URL("../migrations/0007_research_observations.sql", import.meta.url), "utf8"));
const db = { prepare(sql) {
  const statement = (args) => ({
    bind(...values) { return statement(values); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { return { meta: { changes: sqlite.prepare(sql).run(...args).changes } }; },
  });
  return statement([]);
} };
const latest = new Date();
latest.setUTCHours(0, 0, 0, 0);
while ([0, 6].includes(latest.getUTCDay())) latest.setUTCDate(latest.getUTCDate() - 1);
const days = [];
for (const cursor = new Date(latest); days.length < 300; cursor.setUTCDate(cursor.getUTCDate() - 1)) {
  if (![0, 6].includes(cursor.getUTCDay())) days.unshift(cursor.toISOString().slice(0, 10));
}
const prices = Object.fromEntries(["QQQ", "CGDV", "VTV", "SCHD"].map((ticker, asset) => [ticker, new Map(days.map((day, index) => [day, 100 + index * (asset === 0 ? 0.45 : 0.1) + Math.sin(index / 8 + asset) * 2]))]));
const data = { prices, source: "QQQ:yahoo_chart, CGDV:yahoo_chart, VTV:yahoo_chart, SCHD:yahoo_chart", fetchedAt: new Date().toISOString(), cachedAt: Date.now() };
const p = { lookback: 30, threshold: 0.015, confirmDays: 2 };
const metric = calculateMetric(prices, [30], p.threshold, p.confirmDays);
const proof = verificationPayload(data, metric, p);
const boundaryChange = metric.at(-1).pair_CGDV_30;
const boundaryParams = { ...p, threshold: Math.abs(boundaryChange) };
const boundaryMetric = calculateMetric(prices, [30], boundaryParams.threshold, 2);
assert.equal(overview(data, boundaryMetric, boundaryParams).pairs[0].direction, boundaryChange < 0 ? "growth" : "defensive", "threshold equality must agree with the vote calculation");
assert.equal(proof.prior_date, days.at(-31), "30 trading sessions, not 30 calendar days");
for (const row of proof.rows) {
  const independent = (row.asset_now / row.asset_prior) / (row.qqq_now / row.qqq_prior) - 1;
  assert.ok(Math.abs(independent - row.change) < 1e-12);
}
const matrix = sensitivityPayload(data, p);
assert.equal(matrix.rows.length, 6);
assert.equal(matrix.trading_days, 252);
assert.equal(matrix.rows[0].state, proof.state);
assert.equal(sensitivityPayload(data, p), matrix, "same snapshot and parameters reuse the result");
for (const row of matrix.rows.slice(1)) {
  assert.equal([row.lookback !== p.lookback, Math.abs(row.threshold - p.threshold) > 1e-12, row.confirm_days !== p.confirmDays].filter(Boolean).length, 1, "one-factor perturbation");
}
for (const row of matrix.rows) {
  const direct = calculateMetric(prices, [row.lookback], row.threshold, row.confirm_days);
  assert.equal(row.state, direct.at(-1)[`state_${row.lookback}`]);
  assert.equal(row.growth_votes, direct.at(-1)[`risk_on_votes_${row.lookback}`]);
  assert.equal(row.defensive_votes, direct.at(-1)[`risk_off_votes_${row.lookback}`]);
  let prior = null;
  let switches = 0;
  for (const day of direct.slice(-252)) {
    const current = day[`state_${row.lookback}`];
    if (current === "transition") continue;
    if (prior && prior !== current) switches++;
    prior = current;
  }
  assert.equal(row.confirmed_direction_changes, switches);
}
const beforeClose = new Date(`${days.at(-1)}T14:00:00Z`);
const afterClose = new Date(`${days.at(-1)}T21:05:00Z`);
assert.equal(await recordForwardObservation({ DB: db }, data, beforeClose), false);
const incomplete = { ...data, prices: { ...prices, VTV: new Map(prices.VTV) } };
incomplete.prices.VTV.delete(days.at(-1));
assert.equal(await recordForwardObservation({ DB: db }, incomplete, afterClose), false, "all four assets must have the same completed session");
assert.equal(await recordForwardObservation({ DB: db }, data, afterClose), true);
const original = (await forwardObservations({ DB: db })).records[0];
assert.equal(original.signal_date, days.at(-1));
assert.match(original.inputs_sha256, /^[a-f0-9]{64}$/);
prices.CGDV.set(days.at(-1), 999);
assert.equal(await recordForwardObservation({ DB: db }, { ...data, cachedAt: Date.now() + 1 }, new Date(afterClose.getTime() + 60000)), false, "provider revisions cannot overwrite a captured day");
assert.deepEqual((await forwardObservations({ DB: db })).records, [original]);
const tomorrow = new Date(afterClose.getTime() + 86400000);
assert.equal(await recordForwardObservation({ DB: db }, data, tomorrow), false, "do not backfill yesterday under today's timestamp");
assert.equal((await forwardObservations({})).available, false);
sqlite.close();
console.log("PASS: full-precision price reproduction, one-factor sensitivity, cache reuse, post-close capture, immutable records and no historical backfill.");
