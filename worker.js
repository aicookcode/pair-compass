/* Pair Compass research dashboard Worker.
 * Static files are served by the ASSETS binding; this file owns real-data API routes.
 */

const ASSETS = ["QQQ", "CGDV", "VTV", "SCHD"];
const BENCHMARK = "QQQ";
const DEFENSIVES = ["CGDV", "VTV", "SCHD"];
const MIN_AVAILABLE_ASSETS = DEFENSIVES.length;
const ABSOLUTE_FILTER_TYPE = "rolling_high_drawdown";
const ABSOLUTE_FILTER_WINDOW = 15;
const ABSOLUTE_FILTER_THRESHOLD = 0.08;
const ABSOLUTE_EXIT_CONFIRMATION_DAYS = 1;
const ABSOLUTE_REENTRY_CONFIRMATION_DAYS = 3;
const DEFAULT_PROVIDERS = ["yahoo_chart", "nasdaq_historical"];
const SNAPSHOT_KEY = "daily-market-data";
const PUBLIC_PAGE_PATHS = new Map([
  ["/about", "/about.html"],
  ["/pair-trading", "/pair-trading.html"],
  ["/research-cases", "/research-cases.html"],
  ["/methodology", "/methodology.html"],
  ["/data-sources", "/data-sources.html"],
  ["/risk-disclosure", "/risk-disclosure.html"],
  ["/privacy", "/privacy.html"],
  ["/terms", "/terms.html"],
  ["/contact", "/contact.html"],
]);
function canonicalPublicPath(pathname) {
  if (pathname === "/" || pathname === "/index.html" || pathname === "/index") return "/";
  const candidate = pathname.replace(/\/$/, "").replace(/\.html$/, "");
  return PUBLIC_PAGE_PATHS.has(candidate) ? candidate : null;
}
const GOOGLE_ANALYTICS_ID = "G-5BB4S1LBWK";
const GOOGLE_ANALYTICS_TAG = `<script async src="https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ANALYTICS_ID}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${GOOGLE_ANALYTICS_ID}');</script>`;
let cache = null;
let snapshotInflight = null;
let derivedCache = { sourceAt: null, entries: new Map() };
const RESEARCH_MODEL_VERSION = "relative-30-1.5-2-guard15-8-3-v1";
let sensitivityCache = { sourceAt: null, entries: new Map() };

class MarketDataError extends Error {
  constructor(message, code = "market_data_unavailable", status = null) { super(message); this.code = code; this.status = status; }
}

const iso = (date) => date.toISOString().slice(0, 10);
const newYorkDay = (date) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
};
const newYorkSessionInfo = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  return { day: newYorkDay(date), weekday: values.weekday, minutes, isWeekday: !["Sat", "Sun"].includes(values.weekday) };
};
const completedSessionDay = (date = new Date()) => {
  const session = newYorkSessionInfo(date);
  return session.isWeekday && session.minutes >= 16 * 60 + 1 ? session.day : null;
};
const latestExpectedSessionDay = (date = new Date()) => {
  const session = newYorkSessionInfo(date);
  const cursor = new Date(date);
  if (!(session.isWeekday && session.minutes >= 16 * 60 + 1)) cursor.setUTCDate(cursor.getUTCDate() - 1);
  while ([0, 6].includes(cursor.getUTCDay())) cursor.setUTCDate(cursor.getUTCDate() - 1);
  return newYorkDay(cursor);
};
const startDate = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 365 * 12); return d; };
async function fetchWithTimeout(input, init = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const cleanSeries = (entries, ticker) => {
  const map = new Map();
  for (const [day, value] of entries) {
    const numeric = Number(String(value).replace(/[,$]/g, ""));
    const date = String(day).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(numeric) && numeric > 0) map.set(date, numeric);
  }
  if (!map.size) throw new Error(`${ticker}: provider returned no positive prices`);
  return map;
};

async function yahoo(ticker, start, end) {
  const p1 = Math.floor(start.getTime() / 1000);
  const p2 = Math.floor((new Date(end.getTime() + 86400000)).getTime() / 1000);
  let payload;
  let last;
  for (const host of ["query2.finance.yahoo.com", "query1.finance.yahoo.com"]) {
    try {
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${p1}&period2=${p2}&interval=1d&events=history`;
      const response = await fetchWithTimeout(url, { headers: { "User-Agent": "PairAtlas/1.0 research-dashboard" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      payload = await response.json();
      break;
    } catch (error) { last = error; }
  }
  if (!payload) throw new Error(`Yahoo request failed (${last?.message || "unknown error"})`);
  const result = payload?.chart?.result?.[0];
  if (!result) throw new Error("empty Yahoo chart result");
  const timestamps = result.timestamp || [];
  const adjusted = result.indicators?.adjclose?.[0]?.adjclose || [];
  const closes = adjusted.some((value) => value !== null) ? adjusted : (result.indicators?.quote?.[0]?.close || []);
  const regularEnd = Number(result.meta?.currentTradingPeriod?.regular?.end || 0) * 1000;
  const currentDayComplete = regularEnd > 0 && Date.now() >= regularEnd + 60 * 1000;
  // Yahoo's metadata can move to the next New York session before the
  // previous session's daily candle is published. Only suppress a candle
  // when it belongs to the metadata's current regular session, otherwise a
  // completed prior-day close can be mistaken for an in-progress bar.
  const currentTradingDay = regularEnd > 0 ? newYorkDay(new Date(regularEnd)) : newYorkDay(new Date());
  const entries = timestamps
    .map((timestamp, index) => [iso(new Date(timestamp * 1000)), closes[index]])
    // Yahoo may expose the still-forming daily candle during market hours.
    // A daily-close model must not use that partial bar for a signal.
    .filter(([day]) => day !== currentTradingDay || currentDayComplete);
  return cleanSeries(entries, ticker);
}

function nasdaqDate(raw) {
  const match = String(raw || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return match ? `${match[3]}-${match[1]}-${match[2]}` : "";
}

async function nasdaq(ticker, start, end) {
  const url = new URL(`https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/historical`);
  url.search = new URLSearchParams({ assetclass: "etf", fromdate: iso(start), limit: "5000", offset: "0" });
  const response = await fetchWithTimeout(url, { headers: { "Accept": "application/json, text/plain, */*", "Referer": "https://www.nasdaq.com/", "User-Agent": "PairAtlas/1.0 research-dashboard" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  const rows = payload?.data?.tradesTable?.rows || [];
  if (!rows.length) throw new Error(payload?.status?.developerMessage || "Nasdaq returned no historical rows");
  const startDay = iso(start);
  const endDay = iso(end);
  return cleanSeries(rows.map((item) => [nasdaqDate(item.date), item.close]).filter(([day]) => day && day >= startDay && day <= endDay), ticker);
}

function providers(env) {
  const requested = (env.MARKET_DATA_PROVIDERS || DEFAULT_PROVIDERS.join(",")).split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  return requested.filter((name) => DEFAULT_PROVIDERS.includes(name));
}

async function fetchProvider(name, ticker, start, end, env) {
  if (name === "yahoo_chart") return yahoo(ticker, start, end);
  if (name === "nasdaq_historical") return nasdaq(ticker, start, end);
  throw new Error(`unknown provider ${name}`);
}

function snapshotComplete(snapshotData) {
  return Boolean(snapshotData && ASSETS.every((ticker) => snapshotData.prices[ticker] && snapshotData.prices[ticker].size >= 40));
}

function snapshotLatestDay(snapshotData) {
  if (!snapshotData) return null;
  return dateSeries(snapshotData.prices).at(-1) || null;
}

function serializeSnapshot(snapshotData) {
  return JSON.stringify({
    prices: Object.fromEntries(ASSETS.map((ticker) => [ticker, [...(snapshotData.prices[ticker]?.entries() || [])]])),
    source: snapshotData.source,
    fetchedAt: snapshotData.fetchedAt,
    providerErrors: snapshotData.providerErrors,
  });
}

async function loadStoredSnapshot(env) {
  if (!env.DB) return null;
  try {
    const row = await env.DB.prepare("SELECT session_day, fetched_at, payload FROM market_snapshots WHERE cache_key = ?").bind(SNAPSHOT_KEY).first();
    if (!row?.payload) return null;
    const payload = JSON.parse(row.payload);
    const prices = Object.fromEntries(ASSETS.map((ticker) => [ticker, new Map(payload.prices?.[ticker] || [])]));
    return {
      prices,
      source: payload.source || "unavailable",
      fetchedAt: payload.fetchedAt || row.fetched_at,
      providerErrors: payload.providerErrors || {},
      cachedAt: Date.parse(row.fetched_at || payload.fetchedAt || "") || 0,
      sessionDay: row.session_day || null,
    };
  } catch (error) {
    console.warn("Stored market snapshot unavailable", error);
    return null;
  }
}

async function storeSnapshot(env, snapshotData, sessionDay) {
  if (!env.DB || !snapshotComplete(snapshotData)) return;
  try {
    await env.DB.prepare("INSERT INTO market_snapshots (cache_key, session_day, fetched_at, payload) VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET session_day = excluded.session_day, fetched_at = excluded.fetched_at, payload = excluded.payload")
      .bind(SNAPSHOT_KEY, sessionDay, snapshotData.fetchedAt, serializeSnapshot(snapshotData)).run();
  } catch (error) {
    // D1 caching is an optimization. Keep the in-isolate snapshot usable if a
    // deployment has not applied the optional cache migration yet.
    console.warn("Stored market snapshot write failed", error);
  }
}

async function claimRefresh(env, sessionDay) {
  if (!env.DB || !sessionDay) return true;
  try {
    const result = await env.DB.prepare("INSERT INTO market_refresh_locks (cache_key, session_day, claimed_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET session_day = excluded.session_day, claimed_at = excluded.claimed_at WHERE market_refresh_locks.session_day != excluded.session_day")
      .bind(SNAPSHOT_KEY, sessionDay, new Date().toISOString()).run();
    return Number(result.meta?.changes || 0) > 0;
  } catch (error) {
    // If the optional lock migration is not present, the in-isolate promise
    // still prevents duplicate work within this Worker instance.
    console.warn("Market snapshot lock unavailable", error);
    return true;
  }
}

async function snapshot(env) {
  const now = new Date();
  const sessionDay = completedSessionDay(now);
  const expectedDay = latestExpectedSessionDay(now);
  if (!cache) cache = await loadStoredSnapshot(env);
  // During the trading day, overnight/weekend, and before the first close of
  // a newly deployed Worker, keep serving the last complete daily snapshot.
  // A provider refresh is allowed only once the current weekday is past 16:01
  // New York time and the stored snapshot has not been tagged with that day.
  const latestDay = snapshotLatestDay(cache);
  const cacheIsBehind = Boolean(latestDay && latestDay < expectedDay);
  const retryDue = !cache?.cachedAt || Date.now() - cache.cachedAt >= 15 * 60 * 1000;
  if (cache && snapshotComplete(cache) && !cacheIsBehind && (!sessionDay || cache.sessionDay === sessionDay)) return cache;
  // If a provider briefly lags after the close, avoid turning every page
  // request into a provider request while still retrying the stale snapshot.
  if (cache && snapshotComplete(cache) && cacheIsBehind && !retryDue) return cache;
  if (snapshotInflight) return snapshotInflight;
  if (sessionDay && !(await claimRefresh(env, sessionDay))) {
    // Another isolate has claimed today's refresh. Give it a brief chance to
    // write D1, then use that snapshot instead of calling a provider again.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const stored = await loadStoredSnapshot(env);
    if (stored && snapshotComplete(stored)) {
      cache = stored;
      return cache;
    }
    return cache || {
      prices: Object.fromEntries(ASSETS.map((ticker) => [ticker, new Map()])),
      source: "unavailable",
      fetchedAt: new Date().toISOString(),
      providerErrors: { _cache: ["另一个 Worker 实例正在写入当天快照"] },
      cachedAt: Date.now(),
      sessionDay,
    };
  }
  snapshotInflight = (async () => {
    const start = startDate();
    const end = new Date();
    const errors = {};
    let prices = {};
    let usedProvider = null;
    for (const name of providers(env)) {
      const results = await Promise.all(ASSETS.map(async (ticker) => {
        try {
          const values = await fetchProvider(name, ticker, start, end, env);
          if (values.size < 40) throw new Error("too few daily observations");
          return { ticker, values, error: null };
        } catch (error) {
          return { ticker, values: null, error: `${name}: ${error.message}` };
        }
      }));
      if (results.every((item) => item.values)) {
        prices = Object.fromEntries(results.map((item) => [item.ticker, item.values]));
        usedProvider = name;
        break;
      }
      for (const item of results) if (item.error) (errors[item.ticker] ||= []).push(item.error);
    }
    const used = usedProvider ? Object.fromEntries(ASSETS.map((ticker) => [ticker, usedProvider])) : {};
    const source = Object.keys(used).length ? Object.entries(used).map(([ticker, name]) => `${ticker}:${name}`).join(", ") : "unavailable";
    cache = { prices, source, fetchedAt: new Date().toISOString(), providerErrors: errors, cachedAt: Date.now(), sessionDay };
    await storeSnapshot(env, cache, sessionDay);
    return cache;
  })();
  try {
    return await snapshotInflight;
  } finally {
    snapshotInflight = null;
  }
}

function dataIssues(snapshotData) {
  const prices = snapshotData.prices;
  if (!ASSETS.every((ticker) => prices[ticker])) return ["尚未获取到完整的行情数据。"];
  const issues = [];
  let latest = "";
  for (const ticker of ASSETS) {
    const values = prices[ticker];
    const days = [...values.keys()].sort();
    if (values.size < 40) issues.push(`${ticker} 的有效历史不足 40 个交易日。`);
    if (days.at(-1) > latest) latest = days.at(-1);
    const first = days[0];
    const last = days.at(-1);
    const union = new Set([...prices.QQQ.keys(), ...prices.CGDV.keys(), ...prices.VTV.keys(), ...prices.SCHD.keys()]);
    for (const day of [...union].filter((item) => item >= first && item <= last)) {
      if (!values.has(day)) { issues.push(`${ticker} 存在历史缺口。`); break; }
    }
    const age = (Date.now() - Date.parse(`${last}T00:00:00Z`)) / 86400000;
    if (age > 7) issues.push(`${ticker} 行情已超过 7 个自然日未更新。`);
  }
  if (latest && latest > iso(new Date())) issues.push("行情日期晚于当前日期。");
  return [...new Set(issues)];
}

function dateSeries(prices) {
  return [...new Set(ASSETS.flatMap((ticker) => [...(prices[ticker]?.keys() || [])]))].sort();
}

function healthPayload(snapshotData, env) {
  const issues = dataIssues(snapshotData);
  const dates = dateSeries(snapshotData.prices);
  return {
    source: snapshotData.source,
    is_live: !issues.length && snapshotData.source !== "unavailable",
    available: !issues.length && snapshotData.source !== "unavailable",
    issues,
    fetched_at: snapshotData.fetchedAt,
    configured_providers: providers(env),
    provider_errors: snapshotData.providerErrors,
    snapshot_session_day: snapshotData.sessionDay || null,
    snapshot_cached_at: snapshotData.cachedAt ? new Date(snapshotData.cachedAt).toISOString() : null,
    last_updated: dates.at(-1) || null,
    rows: dates.length,
    assets: ASSETS.filter((ticker) => snapshotData.prices[ticker]).map((ticker) => ({ ticker, last_date: [...snapshotData.prices[ticker].keys()].sort().at(-1), missing_values: 0 })),
  };
}

function calculateMetric(prices, lookbacks, threshold, confirmDays) {
  const dates = dateSeries(prices);
  const rows = dates.map((date) => ({ date }));
  for (const lookback of lookbacks) {
    const pairValues = {};
    for (const ticker of DEFENSIVES) pairValues[ticker] = dates.map((day) => prices[ticker]?.has(day) && prices[BENCHMARK]?.has(day) ? prices[ticker].get(day) / prices[BENCHMARK].get(day) : null);
    const onCandidates = [];
    const offCandidates = [];
    let confirmed = null;
    let onStreak = 0;
    let offStreak = 0;
    for (let index = 0; index < dates.length; index += 1) {
      const changes = {};
      for (const ticker of DEFENSIVES) {
        const current = pairValues[ticker][index];
        const prior = index >= lookback ? pairValues[ticker][index - lookback] : null;
        changes[ticker] = current !== null && prior !== null ? current / prior - 1 : null;
        rows[index][`pair_${ticker}_${lookback}`] = changes[ticker];
      }
      const available = DEFENSIVES.filter((ticker) => changes[ticker] !== null).length;
      const riskOn = DEFENSIVES.filter((ticker) => changes[ticker] !== null && changes[ticker] <= -threshold).length;
      const riskOff = DEFENSIVES.filter((ticker) => changes[ticker] !== null && changes[ticker] >= threshold).length;
      const eligible = available >= MIN_AVAILABLE_ASSETS;
      const on = eligible && riskOn >= MIN_AVAILABLE_ASSETS;
      const off = eligible && riskOff >= MIN_AVAILABLE_ASSETS;
      onStreak = on ? onStreak + 1 : 0;
      offStreak = off ? offStreak + 1 : 0;
      if (onStreak >= confirmDays) confirmed = "growth";
      if (offStreak >= confirmDays) confirmed = "defensive";
      const pending = on ? "growth" : off ? "defensive" : null;
      const state = !confirmed || (pending && pending !== confirmed) ? "transition" : confirmed;
      rows[index][`available_assets_${lookback}`] = available;
      rows[index][`risk_on_votes_${lookback}`] = riskOn;
      rows[index][`risk_off_votes_${lookback}`] = riskOff;
      rows[index][`consensus_${lookback}`] = available ? (riskOn - riskOff) / available : null;
      rows[index][`state_${lookback}`] = state;
    }
  }
  return rows;
}

function params(url) {
  const lookback = Number(url.searchParams.get("lookback") || 30);
  const threshold = Number(url.searchParams.get("threshold") || 0.015);
  const confirmDays = Number(url.searchParams.get("confirm_days") || 2);
  if (![30, 35].includes(lookback)) throw new MarketDataError("lookback 必须为 30 或 35", "invalid_parameter");
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 0.5) throw new MarketDataError("threshold 必须在 0 至 0.5 之间", "invalid_parameter");
  if (!Number.isInteger(confirmDays) || confirmDays < 1 || confirmDays > 30) throw new MarketDataError("confirm_days 必须在 1 至 30 之间", "invalid_parameter");
  return { lookback, threshold, confirmDays };
}

async function getValidData(env) {
  const current = await snapshot(env);
  const issues = dataIssues(current);
  if (issues.length) throw new MarketDataError(issues.join(" "), "market_data_invalid");
  return current;
}

function float(value) { return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.round(Number(value) * 1e6) / 1e6; }
function stateLabel(state) { return ({ growth: "成长占优", defensive: "防御占优", transition: "过渡观察" })[state] || "数据不足"; }

function overview(data, metric, p) {
  const latest = metric.at(-1);
  // The video presents 30 or 35 trading days as alternative windows. Use the
  // selected window directly; do not invent a requirement that both agree.
  const state = latest[`state_${p.lookback}`];
  const qqqDates = [...data.prices.QQQ.keys()].sort();
  const stateByDate = new Map(metric.map((row) => [row.date, row[`state_${p.lookback}`]]));
  const absolute = absoluteGuardDetails(data.prices.QQQ, qqqDates, stateByDate);
  const currentAbsolute = { ...absolute.current };
  currentAbsolute.relative_state = state;
  currentAbsolute.relative_state_label = stateLabel(state);
  currentAbsolute.window = ABSOLUTE_FILTER_WINDOW;
  currentAbsolute.threshold = ABSOLUTE_FILTER_THRESHOLD;
  currentAbsolute.reentry_confirmation_days = ABSOLUTE_REENTRY_CONFIRMATION_DAYS;
  currentAbsolute.label = currentAbsolute.triggered ? "绝对防守已触发" : currentAbsolute.ready ? "绝对防守未触发" : "绝对防守数据不足";
  currentAbsolute.next_day_action = currentAbsolute.triggered ? "模型从下一交易日起把 QQQ 持仓比例设为 0%" : currentAbsolute.ready ? "下一交易日可按相对状态设置模型持仓：成长 100%、过渡 50%、防御 0%" : "需要至少 15 个有效收盘日来检查回撤，再连续确认恢复条件";
  return {
    date: latest.date, state, state_label: stateLabel(state), benchmark_price: float(data.prices.QQQ.get(latest.date)),
    consensus: float(latest[`consensus_${p.lookback}`]), risk_on_votes: latest[`risk_on_votes_${p.lookback}`], risk_off_votes: latest[`risk_off_votes_${p.lookback}`], available_assets: latest[`available_assets_${p.lookback}`], lookback: p.lookback, threshold: p.threshold, confirm_days: p.confirmDays,
    pairs: DEFENSIVES.map((ticker) => { const change = latest[`pair_${ticker}_${p.lookback}`]; const assetPrice = data.prices[ticker]?.get(latest.date); const qqqPrice = data.prices.QQQ?.get(latest.date); return { ticker, asset_price: float(assetPrice), ratio: assetPrice > 0 && qqqPrice > 0 ? float(assetPrice / qqqPrice) : null, change: float(change), direction: change !== null && change <= -p.threshold ? "growth" : change !== null && change >= p.threshold ? "defensive" : "neutral" }; }),
    absolute_guard: currentAbsolute,
    absolute_guard_events: absolute.events.slice(-24),
    data_start: metric[0].date, data_end: latest.date,
  };
}

function pairHistory(data, days, lookback = 30) {
  const allDates = dateSeries(data.prices);
  const dates = allDates.slice(-days);
  const firstIndex = allDates.length - dates.length;
  const ratios = {};
  for (const ticker of DEFENSIVES) ratios[ticker] = dates.map((day) => data.prices[ticker]?.has(day) && data.prices.QQQ?.has(day) ? data.prices[ticker].get(day) / data.prices.QQQ.get(day) : null);
  const basePrices = Object.fromEntries(ASSETS.map((ticker) => [ticker, dates.map((day) => data.prices[ticker]?.get(day) ?? null).find((value) => value > 0)]));
  const baseRatios = Object.fromEntries(DEFENSIVES.map((ticker) => [ticker, ratios[ticker].find((value) => value !== null)]));
  return { points: dates.map((day, index) => ({
    date: day,
    raw_ratios: Object.fromEntries(DEFENSIVES.map((ticker) => [ticker, float(ratios[ticker][index])])),
    values: Object.fromEntries(DEFENSIVES.map((ticker) => { const first = baseRatios[ticker]; const value = ratios[ticker][index]; return [ticker, value === null || first === undefined ? null : float(value / first * 100)]; })),
    window_values: Object.fromEntries(DEFENSIVES.map((ticker) => { const priorDay = allDates[firstIndex + index - lookback]; const priorAsset = data.prices[ticker]?.get(priorDay); const priorQqq = data.prices.QQQ?.get(priorDay); const current = ratios[ticker][index]; return [ticker, priorAsset > 0 && priorQqq > 0 && current !== null ? float((current / (priorAsset / priorQqq) - 1) * 100) : null]; })),
    absolute_values: Object.fromEntries(ASSETS.map((ticker) => { const first = basePrices[ticker]; const value = data.prices[ticker]?.get(day); return [ticker, first > 0 && value > 0 ? float(value / first * 100) : null]; })),
  })) };
}

function signals(metric, lookback) {
  const rows = [];
  let previous = null;
  let lastDirectional = null;
  for (const item of metric) {
    if (Number(item[`available_assets_${lookback}`] || 0) < MIN_AVAILABLE_ASSETS) continue;
    const state = item[`state_${lookback}`];
    // A confirmed direction is carried through neutral days. If an opposite
    // candidate fails to confirm, the state returns to that last direction;
    // this is not a new signal and must not be shown with the day's opposite
    // votes as a fresh directional change.
    const newTransition = state === "transition" && previous !== "transition";
    const newDirection = ["growth", "defensive"].includes(state) && state !== lastDirectional;
    if (newTransition || newDirection) {
      rows.push({ date: item.date, state, state_label: stateLabel(state), consensus: float(item[`consensus_${lookback}`]), risk_on_votes: item[`risk_on_votes_${lookback}`], risk_off_votes: item[`risk_off_votes_${lookback}`] });
      if (["growth", "defensive"].includes(state)) lastDirectional = state;
    }
    previous = state;
  }
  return { lookback, signals: rows };
}

function rollingMean(values, dates, window) {
  const means = new Map();
  let sum = 0;
  for (let index = 0; index < dates.length; index += 1) {
    const value = Number(values.get(dates[index]));
    sum += value;
    if (index >= window) sum -= Number(values.get(dates[index - window]));
    if (index >= window - 1) means.set(dates[index], sum / window);
  }
  return means;
}

function rollingMaximum(values, dates, window) {
  const maxima = new Map();
  for (let index = window - 1; index < dates.length; index += 1) {
    let maximum = -Infinity;
    for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
      const value = Number(values.get(dates[cursor]));
      if (Number.isFinite(value)) maximum = Math.max(maximum, value);
    }
    if (Number.isFinite(maximum)) maxima.set(dates[index], maximum);
  }
  return maxima;
}

function rollingHighDrawdownGuard(values, dates, window = ABSOLUTE_FILTER_WINDOW, drawdownThreshold = ABSOLUTE_FILTER_THRESHOLD, exitConfirmationDays = ABSOLUTE_EXIT_CONFIRMATION_DAYS, reentryConfirmationDays = ABSOLUTE_REENTRY_CONFIRMATION_DAYS) {
  const highs = rollingMaximum(values, dates, window);
  const guards = new Map();
  let active = false;
  let exitStreak = 0;
  let reentryStreak = 0;
  for (const day of dates) {
    const price = Number(values.get(day));
    const high = highs.get(day);
    const eligible = Number.isFinite(price) && Number.isFinite(high) && price >= high * (1 - drawdownThreshold);
    if (!eligible) {
      exitStreak += 1;
      reentryStreak = 0;
      if (exitStreak >= exitConfirmationDays) active = false;
    } else if (!active) {
      exitStreak = 0;
      reentryStreak += 1;
      if (reentryStreak >= reentryConfirmationDays) active = true;
    } else {
      exitStreak = 0;
      reentryStreak = reentryConfirmationDays;
    }
    guards.set(day, active);
  }
  return guards;
}

function absoluteGuardDetails(values, dates, states = null, window = ABSOLUTE_FILTER_WINDOW, drawdownThreshold = ABSOLUTE_FILTER_THRESHOLD, exitConfirmationDays = ABSOLUTE_EXIT_CONFIRMATION_DAYS, reentryConfirmationDays = ABSOLUTE_REENTRY_CONFIRMATION_DAYS) {
  const highs = rollingMaximum(values, dates, window);
  const guards = new Map();
  const recoveryStreaks = new Map();
  const events = [];
  let active = false;
  let exitStreak = 0;
  let reentryStreak = 0;
  let episodeNotifiable = false;
  let hasTriggered = false;
  for (let index = 0; index < dates.length; index += 1) {
    const day = dates[index];
    const price = Number(values.get(day));
    const high = highs.get(day);
    const ready = Number.isFinite(price) && Number.isFinite(high);
    const eligible = ready && price >= high * (1 - drawdownThreshold);
    const state = states?.get(day) || null;
    if (!eligible) {
      exitStreak += 1;
      reentryStreak = 0;
      if (active && exitStreak >= exitConfirmationDays) {
        active = false;
        episodeNotifiable = ["growth", "transition"].includes(state);
        hasTriggered = true;
        events.push({ type: "triggered", date: day, relative_state: state, relative_state_label: stateLabel(state), drawdown: ready ? float(price / high - 1) : null, execution_date: dates[index + 1] || null, notifiable: episodeNotifiable });
      }
    } else if (!active) {
      exitStreak = 0;
      reentryStreak += 1;
      if (reentryStreak >= reentryConfirmationDays) {
        active = true;
        if (hasTriggered) events.push({ type: "recovered", date: day, relative_state: state, relative_state_label: stateLabel(state), drawdown: float(price / high - 1), execution_date: dates[index + 1] || null, recovery_streak: reentryStreak, relative_exposure: ({ growth: 1, defensive: 0, transition: 0.5 })[state] ?? 0, notifiable: episodeNotifiable });
        hasTriggered = false;
        episodeNotifiable = false;
      }
    } else {
      exitStreak = 0;
      reentryStreak = reentryConfirmationDays;
    }
    guards.set(day, active);
    recoveryStreaks.set(day, !active && eligible ? reentryStreak : 0);
  }
  const latest = dates.at(-1);
  const latestHigh = highs.get(latest);
  const latestPrice = Number(values.get(latest));
  const ready = Number.isFinite(latestPrice) && Number.isFinite(latestHigh);
  const latestEvent = events.at(-1)?.date === latest ? events.at(-1) : null;
  return {
    guards,
    recoveryStreaks,
    events,
    current: {
      ready,
      active: guards.get(latest) === true,
      allows_qqq: guards.get(latest) === true,
      triggered: ready && guards.get(latest) !== true,
      date: latest,
      drawdown: ready ? float(latestPrice / latestHigh - 1) : null,
      recovery_streak: recoveryStreaks.get(latest) || 0,
      event: latestEvent,
    },
  };
}

function lineStats(rows, key, returns, years) {
  let peak = Number(rows[0][key]);
  let peakDate = rows[0].date;
  let maxDrawdown = 0;
  let drawdownPeakDate = rows[0].date;
  let drawdownTroughDate = rows[0].date;
  for (const row of rows) {
    const value = Number(row[key]);
    if (value > peak) {
      peak = value;
      peakDate = row.date;
    }
    const drawdown = value / peak - 1;
    if (drawdown < maxDrawdown) {
      maxDrawdown = drawdown;
      drawdownPeakDate = peakDate;
      drawdownTroughDate = row.date;
    }
  }
  const usable = returns.filter((value) => Number.isFinite(value));
  const average = usable.length ? usable.reduce((total, value) => total + value, 0) / usable.length : 0;
  const variance = usable.length > 1 ? usable.reduce((total, value) => total + (value - average) ** 2, 0) / (usable.length - 1) : 0;
  const deviation = Math.sqrt(variance);
  return {
    total_return: float(Number(rows.at(-1)[key]) - 1),
    annualized_return: float(Number(rows.at(-1)[key]) ** (1 / years) - 1),
    max_drawdown: float(maxDrawdown),
    volatility: float(deviation * Math.sqrt(252)),
    sharpe: float(deviation ? average / deviation * Math.sqrt(252) : 0),
    drawdown_peak_date: drawdownPeakDate,
    drawdown_trough_date: drawdownTroughDate,
  };
}

function backtest(data, metric, lookback) {
  const completeIndex = metric.findIndex((row) => ASSETS.every((ticker) => data.prices[ticker]?.has(row.date)));
  const startIndex = completeIndex + lookback;
  if (completeIndex < 0 || startIndex >= metric.length) throw new MarketDataError("三资产共同历史不足以覆盖比较周期。", "market_data_invalid");
  const qqq = data.prices.QQQ;
  const qqqDates = [...qqq.keys()].sort();
  const stateByDate = new Map(metric.map((row) => [row.date, row[`state_${lookback}`]]));
  const absoluteDetails = absoluteGuardDetails(qqq, qqqDates, stateByDate);
  const absoluteGuardState = absoluteDetails.guards;
  const start = metric[startIndex].date;
  const rows = [{ date: start, strategy: 1, signal_only: 1, benchmark: 1 }];
  const strategyReturns = [];
  const signalReturns = [];
  const benchmarkReturns = [];
  const strategyWeights = [0];
  const signalWeights = [0];
  const absoluteGuards = [false];
  let changes = 0;
  let previousState = metric[startIndex][`state_${lookback}`];
  for (let index = startIndex + 1; index < metric.length; index += 1) {
    const current = metric[index];
    const prior = metric[index - 1];
    const prevPrice = qqq.get(prior.date);
    const currentPrice = qqq.get(current.date);
    const ret = prevPrice && currentPrice ? currentPrice / prevPrice - 1 : 0;
    const state = prior[`state_${lookback}`];
    if (state !== previousState && ["growth", "defensive"].includes(state)) changes += 1;
    previousState = state;
    const signalWeight = state === "growth" ? 1 : state === "defensive" ? 0 : 0.5;
    // The guard was confirmed at the prior close and therefore applies to the
    // next trading day's return. A failed close exits immediately; recovery
    // needs three qualifying closes before QQQ exposure is restored.
    const absoluteGuard = absoluteGuardState.get(prior.date) === true;
    const weight = absoluteGuard ? signalWeight : 0;
    signalReturns.push(signalWeight * ret);
    strategyReturns.push(weight * ret);
    benchmarkReturns.push(ret);
    signalWeights.push(signalWeight);
    strategyWeights.push(weight);
    absoluteGuards.push(absoluteGuard);
    const previous = rows.at(-1);
    rows.push({ date: current.date, strategy: previous.strategy * (1 + weight * ret), signal_only: previous.signal_only * (1 + signalWeight * ret), benchmark: previous.benchmark * (1 + ret) });
  }
  const years = Math.max((Date.parse(`${metric.at(-1).date}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / (365.25 * 86400000), 1 / 365.25);
  const strategyStats = lineStats(rows, "strategy", strategyReturns, years);
  const signalStats = lineStats(rows, "signal_only", signalReturns, years);
  const benchmarkStats = lineStats(rows, "benchmark", benchmarkReturns, years);
  const points = rows.map((point) => ({ date: point.date, strategy: float(point.strategy * 100), signal_only: float(point.signal_only * 100), benchmark: float(point.benchmark * 100) }));
  return {
    lookback,
    period_start: start,
    period_end: rows.at(-1).date,
    trading_days: rows.length,
    minimum_assets: MIN_AVAILABLE_ASSETS,
    absolute_filter: "QQQ 较近 15 个交易日最高收盘价下跌超过 8% 后，下一交易日起暂停持仓；回撤恢复到不超过 8% 并连续满足 3 个收盘日后解除",
    absolute_filter_type: ABSOLUTE_FILTER_TYPE,
    absolute_filter_window: ABSOLUTE_FILTER_WINDOW,
    absolute_filter_threshold: ABSOLUTE_FILTER_THRESHOLD,
    exit_confirmation_days: ABSOLUTE_EXIT_CONFIRMATION_DAYS,
    reentry_confirmation_days: ABSOLUTE_REENTRY_CONFIRMATION_DAYS,
    total_return: strategyStats.total_return,
    annualized_return: strategyStats.annualized_return,
    benchmark_return: benchmarkStats.total_return,
    benchmark_annualized_return: benchmarkStats.annualized_return,
    max_drawdown: strategyStats.max_drawdown,
    benchmark_max_drawdown: benchmarkStats.max_drawdown,
    volatility: strategyStats.volatility,
    benchmark_volatility: benchmarkStats.volatility,
    sharpe: strategyStats.sharpe,
    benchmark_sharpe: benchmarkStats.sharpe,
    signal_only_return: signalStats.total_return,
    signal_only_annualized_return: signalStats.annualized_return,
    signal_only_max_drawdown: signalStats.max_drawdown,
    signal_only_sharpe: signalStats.sharpe,
    drawdown_peak_date: strategyStats.drawdown_peak_date,
    drawdown_trough_date: strategyStats.drawdown_trough_date,
    benchmark_drawdown_peak_date: benchmarkStats.drawdown_peak_date,
    benchmark_drawdown_trough_date: benchmarkStats.drawdown_trough_date,
    signal_only_exposure: float(signalWeights.reduce((total, value) => total + value, 0) / signalWeights.length),
    strategy_exposure: float(strategyWeights.reduce((total, value) => total + value, 0) / strategyWeights.length),
    absolute_guard_active: float(absoluteGuards.filter(Boolean).length / absoluteGuards.length),
    filter_changes: absoluteGuards.reduce((total, value, index) => index && value !== absoluteGuards[index - 1] ? total + 1 : total, 0),
    absolute_guard_events: absoluteDetails.events.slice(-24),
    signal_changes: changes,
    points,
  };
}

function derivedResults(data, p) {
  const sourceAt = data.cachedAt || data.fetchedAt;
  if (derivedCache.sourceAt !== sourceAt) {
    derivedCache = { sourceAt, entries: new Map() };
  }
  const key = `${p.lookback}:${p.threshold}:${p.confirmDays}`;
  const cached = derivedCache.entries.get(key);
  if (cached) return cached;

  const metric = calculateMetric(data.prices, [30, 35], p.threshold, p.confirmDays);
  const result = {
    overview: overview(data, metric, p),
    pairs: pairHistory(data, 180, p.lookback),
    signals: signals(metric, p.lookback),
    backtest: backtest(data, metric, p.lookback),
    verification: verificationPayload(data, metric, p),
  };
  // The UI only exposes a small finite set of parameters. Keep a hard bound
  // anyway so arbitrary query strings cannot grow an isolate's heap forever.
  if (derivedCache.entries.size >= 20) derivedCache.entries.delete(derivedCache.entries.keys().next().value);
  derivedCache.entries.set(key, result);
  return result;
}

function verificationPayload(data, metric, p) {
  const latest = metric.at(-1);
  const prior = metric[metric.length - 1 - p.lookback];
  const rows = DEFENSIVES.map((ticker) => {
    const assetNow = data.prices[ticker]?.get(latest.date) ?? null;
    const assetPrior = data.prices[ticker]?.get(prior?.date) ?? null;
    const qqqNow = data.prices.QQQ?.get(latest.date) ?? null;
    const qqqPrior = data.prices.QQQ?.get(prior?.date) ?? null;
    const change = latest[`pair_${ticker}_${p.lookback}`];
    return { ticker, asset_now: assetNow, asset_prior: assetPrior, qqq_now: qqqNow, qqq_prior: qqqPrior, ratio_now: assetNow > 0 && qqqNow > 0 ? assetNow / qqqNow : null, ratio_prior: assetPrior > 0 && qqqPrior > 0 ? assetPrior / qqqPrior : null, change, vote: change === null ? "unavailable" : change <= -p.threshold ? "growth" : change >= p.threshold ? "defensive" : "neutral" };
  });
  return {
    formula: "(asset_now / qqq_now) / (asset_prior / qqq_prior) - 1",
    as_of: latest.date, prior_date: prior?.date || null,
    parameters: { lookback: p.lookback, threshold: p.threshold, confirm_days: p.confirmDays, required_votes: 3 },
    source: data.source, fetched_at: data.fetchedAt,
    price_basis: data.source.includes("yahoo_chart") ? "Yahoo Finance adjusted close (ordinary close when adjusted data is unavailable)" : "Nasdaq ordinary close",
    rows,
    confirmation: metric.slice(-Math.max(p.confirmDays + 1, 5)).map((row) => ({ date: row.date, growth_votes: row[`risk_on_votes_${p.lookback}`], defensive_votes: row[`risk_off_votes_${p.lookback}`], state: row[`state_${p.lookback}`] })),
    state: latest[`state_${p.lookback}`],
  };
}

function sensitivityPayload(data, p) {
  const sourceAt = data.cachedAt || data.fetchedAt;
  if (sensitivityCache.sourceAt !== sourceAt) sensitivityCache = { sourceAt, entries: new Map() };
  const key = `${p.lookback}:${p.threshold}:${p.confirmDays}`;
  if (sensitivityCache.entries.has(key)) return sensitivityCache.entries.get(key);
  // Change one assumption at a time. This is a state-stability experiment,
  // not a grid search ranked by past returns. No extra provider calls.
  const candidates = [
    { label: "当前设置", ...p },
    { label: "另一比较周期", ...p, lookback: p.lookback === 30 ? 35 : 30 },
    { label: "投票门槛降低 0.5 个百分点", ...p, threshold: Math.max(0, p.threshold - 0.005) },
    { label: "投票门槛提高 0.5 个百分点", ...p, threshold: Math.min(0.5, p.threshold + 0.005) },
    { label: "少确认一天", ...p, confirmDays: Math.max(1, p.confirmDays - 1) },
    { label: "多确认一天", ...p, confirmDays: Math.min(30, p.confirmDays + 1) },
  ];
  const rows = [];
  const seen = new Set();
  const allDates = dateSeries(data.prices);
  const ratios = DEFENSIVES.map((ticker) => allDates.map((day) => data.prices[ticker]?.has(day) && data.prices.QQQ?.has(day) ? data.prices[ticker].get(day) / data.prices.QQQ.get(day) : null));
  const changesByWindow = new Map([30, 35].map((window) => [window, ratios.map((values) => values.map((value, index) => value !== null && index >= window && values[index - window] !== null ? value / values[index - window] - 1 : null))]));
  for (const candidate of candidates) {
    const identity = `${candidate.lookback}:${candidate.threshold}:${candidate.confirmDays}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const pairChanges = changesByWindow.get(candidate.lookback);
    let changes = 0;
    let direction = null;
    let confirmed = null;
    let onStreak = 0;
    let offStreak = 0;
    let state = "transition";
    let growthVotes = 0;
    let defensiveVotes = 0;
    for (let index = 0; index < allDates.length; index++) {
      growthVotes = 0; defensiveVotes = 0;
      for (const values of pairChanges) {
        const value = values[index];
        if (value !== null && value <= -candidate.threshold) growthVotes++;
        if (value !== null && value >= candidate.threshold) defensiveVotes++;
      }
      const on = growthVotes === 3;
      const off = defensiveVotes === 3;
      onStreak = on ? onStreak + 1 : 0;
      offStreak = off ? offStreak + 1 : 0;
      if (onStreak >= candidate.confirmDays) confirmed = "growth";
      if (offStreak >= candidate.confirmDays) confirmed = "defensive";
      const pending = on ? "growth" : off ? "defensive" : null;
      state = !confirmed || (pending && pending !== confirmed) ? "transition" : confirmed;
      if (index < allDates.length - 252 || state === "transition") continue;
      if (direction && state !== direction) changes++;
      direction = state;
    }
    rows.push({ label: candidate.label, lookback: candidate.lookback, threshold: candidate.threshold, confirm_days: candidate.confirmDays, state, growth_votes: growthVotes, defensive_votes: defensiveVotes, confirmed_direction_changes: changes });
  }
  const dates = allDates.slice(-252);
  const result = { as_of: dates.at(-1), period_start: dates[0], trading_days: dates.length, rows };
  if (sensitivityCache.entries.size >= 20) sensitivityCache.entries.delete(sensitivityCache.entries.keys().next().value);
  sensitivityCache.entries.set(key, result);
  return result;
}

async function recordForwardObservation(env, data, now = new Date()) {
  if (!env.DB || dataIssues(data).length) return false;
  const latestDay = dateSeries(data.prices).at(-1);
  // Never backfill a historical signal and call it a forward observation.
  if (completedSessionDay(now) !== latestDay) return false;
  if (!ASSETS.every((ticker) => data.prices[ticker]?.has(latestDay))) return false;
  const existing = await env.DB.prepare("SELECT signal_date FROM research_observations WHERE model_version = ? AND signal_date = ?").bind(RESEARCH_MODEL_VERSION, latestDay).first();
  if (existing) return false;
  const p = { lookback: 30, threshold: 0.015, confirmDays: 2 };
  const result = derivedResults(data, p);
  const inputs = JSON.stringify(result.verification);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(inputs));
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const payload = {
    model_version: RESEARCH_MODEL_VERSION, signal_date: latestDay, captured_at: now.toISOString(),
    state: result.overview.state, absolute_guard_triggered: result.overview.absolute_guard.triggered,
    next_session_qqq_exposure: result.overview.absolute_guard.triggered ? 0 : ({ growth: 1, transition: 0.5, defensive: 0 })[result.overview.state],
    inputs_sha256: hash, verification: result.verification,
  };
  const inserted = await env.DB.prepare("INSERT INTO research_observations (model_version, signal_date, captured_at, payload) VALUES (?, ?, ?, ?) ON CONFLICT(model_version, signal_date) DO NOTHING")
    .bind(RESEARCH_MODEL_VERSION, latestDay, now.toISOString(), JSON.stringify(payload)).run();
  return Number(inserted.meta?.changes || 0) > 0;
}

async function forwardObservations(env) {
  if (!env.DB) return { available: false, records: [], message: "Saved observation storage is temporarily unavailable." };
  try {
    const rows = await env.DB.prepare("SELECT payload FROM research_observations WHERE model_version = ? ORDER BY signal_date DESC LIMIT 60").bind(RESEARCH_MODEL_VERSION).all();
    const records = (rows.results || []).map((row) => JSON.parse(row.payload));
    return { available: true, model_version: RESEARCH_MODEL_VERSION, records, message: "Records capture the first default-model calculation after each valid close; history is not backfilled or rewritten." };
  } catch (error) {
    console.error("Forward observations unavailable", error);
    return { available: false, records: [], message: "Saved observations are temporarily unavailable; please retry." };
  }
}

async function api(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/api/research/observations") return json(await forwardObservations(env));
  if (url.pathname === "/api/research/sensitivity" || url.pathname === "/api/research/export") {
    const p = params(url);
    const data = await getValidData(env);
    if (url.pathname.endsWith("sensitivity")) return json(sensitivityPayload(data, p));
    return json({ exported_at: new Date().toISOString(), kind: "historical_reconstruction", verification: derivedResults(data, p).verification, prices: Object.fromEntries(ASSETS.map((ticker) => [ticker, [...data.prices[ticker].entries()].sort(([a], [b]) => a.localeCompare(b))])), assumptions: { execution: "prior_close_signal_applies_to_next_close_to_close_return", exposure: { growth: 1, transition: 0.5, defensive: 0 }, cash_return: 0, fees_slippage_taxes: "excluded", absolute_guard: { window: 15, drawdown_threshold: 0.08, recovery_closes: 3 }, warning: "Adjusted historical prices may be revised. A reconstruction using current prices is not the same as a contemporaneous daily record; close-to-close simulated exposure is not an actual execution. For the Chinese interface, use /zh/index.html." } });
  }
  if (url.pathname === "/api/notifications/bind/request" && request.method === "POST") return requestEmailVerification(request, env, "bind");
  if (url.pathname === "/api/notifications/bind/verify" && request.method === "POST") return verifyEmailAddress(request, env, "bind");
  if (url.pathname === "/api/notifications/unbind/request" && request.method === "POST") return requestEmailVerification(request, env, "unbind");
  if (url.pathname === "/api/notifications/unbind/verify" && request.method === "POST") return verifyEmailAddress(request, env, "unbind");
  if (url.pathname === "/api/notifications/status" && request.method === "GET") {
    const providers = configuredEmailProviders(env);
    const capacity = env.DB ? await emailBindingCapacity(env) : null;
    return json({ configured: Boolean(env.DB && Object.values(providers).some(Boolean)), providers, capacity });
  }
  if (url.pathname === "/api/data-health") {
    const data = await snapshot(env);
    return json(healthPayload(data, env));
  }
  const researchPaths = new Set(["/api/dashboard", "/api/overview", "/api/pairs", "/api/signals", "/api/backtest"]);
  if (!researchPaths.has(url.pathname)) return new Response("Not found", { status: 404 });
  const p = params(url);
  const data = await getValidData(env);
  const derived = derivedResults(data, p);
  if (url.pathname === "/api/dashboard") {
    return json({
      overview: derived.overview,
      pairs: { lookback: p.lookback, ...derived.pairs },
      signals: derived.signals,
      backtest: derived.backtest,
      health: healthPayload(data, env),
      verification: derived.verification,
    });
  }
  if (url.pathname === "/api/overview") return json(derived.overview);
  if (url.pathname === "/api/pairs") return json({ lookback: p.lookback, ...derived.pairs });
  if (url.pathname === "/api/signals") return json(derived.signals);
  return json(derived.backtest);
}

function json(body, status = 200) { return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } }); }

const DEFAULT_MODEL_KEY = "default:30:0.015:2";
const ABSOLUTE_GUARD_MODEL_KEY = "absolute:rolling-high-15-0.08-3";
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VERIFICATION_TTL_MS = 10 * 60 * 1000;
const VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000;
const VERIFICATION_MAX_ATTEMPTS = 5;
const VERIFICATION_24H_MS = 24 * 60 * 60 * 1000;
const VERIFICATION_EMAIL_24H_LIMIT = 4;
const VERIFICATION_IP_24H_LIMIT = 20;
const RESERVE_VERIFICATION_SQL = `
  INSERT INTO email_verifications (id, email, purpose, code_hash, expires_at, created_at, request_ip)
  SELECT ?, ?, ?, ?, ?, ?, ?
  WHERE NOT EXISTS (
    SELECT 1 FROM email_verifications
    WHERE (email = ? OR request_ip = ?) AND created_at > ?
  )
  AND (SELECT COUNT(*) FROM email_verifications WHERE email = ? AND created_at > ?) < ?
  AND (SELECT COUNT(*) FROM email_verifications WHERE request_ip = ? AND created_at > ?) < ?
  AND (SELECT COUNT(*) FROM email_verifications WHERE created_at > ?) < ?
  AND (? = 'unbind' OR
       (SELECT COUNT(*) FROM email_verifications WHERE purpose = 'bind' AND created_at > ?) < ?)
`;
const PUBLIC_SITE_URL = "https://tradeview.de5.net/";
const CAPACITY_ALERT_KEY = "email-bindings-over-90-percent";
const ACTIVATE_SUBSCRIBER_SQL = "INSERT INTO subscribers (email, active, created_at) SELECT ?, 1, ? WHERE (SELECT COUNT(*) FROM subscribers WHERE active = 1) < ? ON CONFLICT(email) DO UPDATE SET active = 1 WHERE subscribers.active = 0";
const escapeHtml = (value) => String(value).replace(/[&<>\"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character]));

function requireDatabase(env) {
  if (!env.DB) throw new MarketDataError("通知服务尚未配置数据库，请先绑定 Cloudflare D1。", "notification_not_configured");
  return env.DB;
}

function configuredEmailProviders(env) {
  return {
    brevo: Boolean(env.BREVO_API_KEY && (env.BREVO_FROM_EMAIL || env.ALERT_FROM_EMAIL)),
    resend: Boolean(env.RESEND_API_KEY && (env.RESEND_FROM_EMAIL || env.ALERT_FROM_EMAIL)),
    cloudflare: Boolean(env.SEND_EMAIL && typeof globalThis.EmailMessage === "function" && (env.CLOUDFLARE_FROM_EMAIL || env.ALERT_FROM_EMAIL)),
  };
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (!emailPattern.test(email) || email.length > 254) throw new MarketDataError("请输入有效的邮箱地址。", "invalid_email");
  return email;
}

function emailBindingLimit(env) {
  const configured = Number(env.EMAIL_BINDING_CAPACITY || 500);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 500;
}

function verificationLimit(value, fallback) {
  const configured = Number(value);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : fallback;
}

function verificationDailyLimits(env) {
  const total = verificationLimit(env.EMAIL_VERIFICATION_TOTAL_24H_LIMIT, 60);
  const bind = Math.min(total, verificationLimit(env.EMAIL_VERIFICATION_BIND_24H_LIMIT, 40));
  return { total, bind };
}

async function emailBindingCapacity(env) {
  const row = await requireDatabase(env).prepare("SELECT COUNT(*) AS active FROM subscribers WHERE active = 1").first();
  const active = Number(row?.active || 0);
  const limit = emailBindingLimit(env);
  return { active, limit, full: active >= limit, warning: active * 10 > limit * 9 };
}

async function maybeSendCapacityAlert(env) {
  const db = requireDatabase(env);
  const capacity = await emailBindingCapacity(env);
  if (!capacity.warning) {
    await db.prepare("DELETE FROM notification_capacity_alerts WHERE alert_key = ?").bind(CAPACITY_ALERT_KEY).run();
    return;
  }
  const claimedAt = new Date().toISOString();
  const claim = await db.prepare("INSERT INTO notification_capacity_alerts (alert_key, limit_value, claimed_at) VALUES (?, ?, ?) ON CONFLICT(alert_key) DO UPDATE SET limit_value = excluded.limit_value, claimed_at = excluded.claimed_at WHERE notification_capacity_alerts.limit_value <> excluded.limit_value").bind(CAPACITY_ALERT_KEY, capacity.limit, claimedAt).run();
  if (!claim.meta?.changes) return;
  const recipient = normalizeEmail(env.CAPACITY_ALERT_EMAIL || "hello@tradeview.de5.net");
  const subject = `Pair Compass alert capacity ${capacity.active}/${capacity.limit} / 邮箱提醒名额`;
  const textBody = ["Pair Compass alert capacity warning", "", `Active bindings: ${capacity.active}`, `Capacity: ${capacity.limit}`, `Usage: ${(capacity.active / capacity.limit * 100).toFixed(1)}%`, "Capacity is above 90%; review provider sending limits and increase EMAIL_BINDING_CAPACITY if needed.", "New bindings pause at the limit; existing alerts and unbinding remain available.", "", `中文：Pair Compass 邮箱提醒名额预警`, `当前已绑定：${capacity.active}`, `绑定上限：${capacity.limit}`, "已超过 90%，请评估邮件服务商额度。", "", PUBLIC_SITE_URL].join("\n");
  const htmlBody = `<div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7;color:#172625"><h2>Pair Compass alert capacity warning</h2><p>Active bindings: <strong>${capacity.active} / ${capacity.limit}</strong> (${(capacity.active / capacity.limit * 100).toFixed(1)}%)</p><p>Capacity is above 90%; review provider sending limits and increase <code>EMAIL_BINDING_CAPACITY</code> if needed.</p><hr><h2 lang="zh-CN">邮箱提醒名额预警</h2><p lang="zh-CN">当前已绑定：<strong>${capacity.active} / ${capacity.limit}</strong>（${(capacity.active / capacity.limit * 100).toFixed(1)}%）</p><p><a href="${PUBLIC_SITE_URL}">${PUBLIC_SITE_URL}</a></p></div>`;
  try {
    await sendEmail(env, recipient, subject, textBody, htmlBody);
  } catch (error) {
    await db.prepare("DELETE FROM notification_capacity_alerts WHERE alert_key = ? AND limit_value = ? AND claimed_at = ?").bind(CAPACITY_ALERT_KEY, capacity.limit, claimedAt).run();
    throw error;
  }
}

function requestIp(request) {
  return String(request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown").split(",")[0].trim().slice(0, 128) || "unknown";
}

function verificationCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
}

async function digestHex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function verificationSubject(purpose) {
  return `Pair Compass email ${purpose === "bind" ? "binding" : "unbinding"} code / 邮箱${purpose === "bind" ? "绑定" : "解绑"}验证码`;
}

function verificationText(email, code, purpose) {
  const action = purpose === "bind" ? "绑定邮箱状态提醒" : "解绑邮箱状态提醒";
  return [`Pair Compass ${purpose === "bind" ? "email binding code" : "email unbinding code"}`, `You are ${purpose === "bind" ? "binding" : "unbinding"} alerts for: ${email}`, `Verification code: ${code}`, "This code expires in 10 minutes and can be used once.", "If you did not request this, ignore this email.", "", `Open Pair Compass: ${PUBLIC_SITE_URL}`, "Public market research; no trades are executed.", "", `中文：Pair Compass ${action}验证码`, `你正在${purpose === "bind" ? "绑定" : "解绑"}：${email}`, `验证码：${code}`, "验证码 10 分钟内有效，仅可使用一次。"].join("\n");
}

function verificationHtml(email, code, purpose) {
  const action = purpose === "bind" ? "绑定邮箱状态提醒" : "解绑邮箱状态提醒";
  return `<div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7;color:#172625"><h2>Pair Compass ${action}验证码</h2><p>你正在${purpose === "bind" ? "绑定" : "解绑"}：${escapeHtml(email)}</p><p style="font-size:28px;letter-spacing:8px;font-weight:700;color:#075651">${escapeHtml(code)}</p><p>验证码 10 分钟内有效，仅可使用一次。</p><p><a href="${PUBLIC_SITE_URL}" style="color:#075651;font-weight:700">打开 Pair Compass 网站</a><br /><span style="color:#687a75;font-size:12px">${PUBLIC_SITE_URL}</span></p><p style="color:#687a75;font-size:12px">如果不是你本人操作，请忽略这封邮件。Pair Compass 只提供公开行情研究，不执行交易。</p></div>`;
}

function confirmationSubject(purpose) {
  return purpose === "bind" ? "Pair Compass email alerts enabled / 邮箱绑定成功" : "Pair Compass email alerts disabled / 邮箱解绑成功";
}

function confirmationText(email, purpose) {
  if (purpose === "bind") {
    return ["Pair Compass email alerts enabled", "", `Email: ${email}`, "You will receive a public research summary when the relative state or QQQ drawdown guard changes under the default rules.", "Default alerts use a 30-session window, a ±1.5% vote threshold and two confirmation closes.", `Open the dashboard: ${PUBLIC_SITE_URL}`, "To stop alerts, request an unbinding code on the site.", "", "中文：Pair Compass 邮箱绑定成功", `邮箱：${email}`, "你已完成邮箱绑定。之后当相对状态或 QQQ 回撤防守状态发生符合规则的变化时，系统会发送研究摘要。", "Pair Compass 只提供公开行情研究，不执行交易。"].join("\n");
  }
  return ["Pair Compass email alerts disabled", "", `Email: ${email}`, "This address will no longer receive new relative-state or QQQ drawdown alerts.", `Open the site to re-enable alerts or view research: ${PUBLIC_SITE_URL}`, "", "中文：Pair Compass 邮箱解绑成功", `邮箱：${email}`, "你已完成邮箱解绑，系统不会继续向该地址发送新的提醒。", "Pair Compass 只提供公开行情研究，不执行交易。"].join("\n");
}

function confirmationHtml(email, purpose) {
  const bound = purpose === "bind";
  const enTitle = bound ? "Email alerts enabled" : "Email alerts disabled";
  const enDetail = bound ? "You will receive public research summaries when the relative state or QQQ drawdown guard changes." : "This address will no longer receive new relative-state or QQQ drawdown alerts.";
  const zhTitle = bound ? "邮箱绑定成功" : "邮箱解绑成功";
  const zhDetail = bound ? "你已完成邮箱绑定。之后当相对状态或 QQQ 回撤防守状态发生符合规则的变化时，系统会发送研究摘要。" : "你已完成邮箱解绑，系统不会继续向该地址发送新的提醒。";
  return `<div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.7;color:#172625"><h2>Pair Compass · ${enTitle}</h2><p>Email: ${escapeHtml(email)}</p><p>${enDetail}</p>${bound ? "<p>Default alerts use a 30-session window, ±1.5% threshold and two confirmation closes.</p>" : ""}<p><a href="${PUBLIC_SITE_URL}" style="color:#075651;font-weight:700">Open Pair Compass</a><br /><span style="color:#687a75;font-size:12px">${PUBLIC_SITE_URL}</span></p><hr><h2 lang="zh-CN">Pair Compass · ${zhTitle}</h2><p lang="zh-CN">邮箱：${escapeHtml(email)}</p><p lang="zh-CN">${zhDetail}</p><p style="color:#687a75;font-size:12px">Public market research; no trades are executed. / 该邮件为公开行情研究，不执行交易。</p></div>`;
}

async function requestEmailVerification(request, env, purpose) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  const db = requireDatabase(env);
  if (!Object.values(configuredEmailProviders(env)).some(Boolean)) throw new MarketDataError("邮箱提醒服务尚未配置，请稍后重试。", "notification_not_configured", 503);
  const current = await db.prepare("SELECT active FROM subscribers WHERE email = ?").bind(email).first();
  if (purpose === "bind" && Number(current?.active) === 1) return json({ ok: false, code: "already_bound", message: "该邮箱已经绑定，无需重复操作。" }, 409);
  if (purpose === "unbind" && Number(current?.active) !== 1) return json({ ok: false, code: "not_bound", message: "该邮箱尚未绑定。" }, 404);
  if (purpose === "bind" && (await emailBindingCapacity(env)).full) throw new MarketDataError("邮件提醒名额已满，正在增加中，请稍后重试。", "binding_capacity_full", 409);
  const ip = requestIp(request);
  const now = Date.now();
  const cooldownCutoff = new Date(now - VERIFICATION_RESEND_COOLDOWN_MS).toISOString();
  const dayCutoff = new Date(now - VERIFICATION_24H_MS).toISOString();
  const limits = verificationDailyLimits(env);
  const code = verificationCode();
  const id = crypto.randomUUID();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + VERIFICATION_TTL_MS).toISOString();
  const codeHash = await digestHex(code);
  // Reserve the send inside one D1 write. Concurrent requests cannot all pass
  // a read-then-send cooldown check before any of them inserts a row.
  const reserved = await db.prepare(RESERVE_VERIFICATION_SQL).bind(
    id, email, purpose, codeHash, expiresAt, createdAt, ip,
    email, ip, cooldownCutoff,
    email, dayCutoff, VERIFICATION_EMAIL_24H_LIMIT,
    ip, dayCutoff, VERIFICATION_IP_24H_LIMIT,
    dayCutoff, limits.total,
    purpose, dayCutoff, limits.bind,
  ).run();
  if (!reserved.meta?.changes) {
    const recent = await db.prepare("SELECT id FROM email_verifications WHERE (email = ? OR request_ip = ?) AND created_at > ? LIMIT 1").bind(email, ip, cooldownCutoff).first();
    if (recent) throw new MarketDataError("验证码发送过于频繁，请等待至少 60 秒再试。", "verification_rate_limited", 429);
    const emailCount = await db.prepare("SELECT COUNT(*) AS total FROM email_verifications WHERE email = ? AND created_at > ?").bind(email, dayCutoff).first();
    if (Number(emailCount?.total || 0) >= VERIFICATION_EMAIL_24H_LIMIT) throw new MarketDataError("该邮箱在过去 24 小时内获取验证码次数较多，请稍后重试。", "verification_rate_limited", 429);
    const ipCount = await db.prepare("SELECT COUNT(*) AS total FROM email_verifications WHERE request_ip = ? AND created_at > ?").bind(ip, dayCutoff).first();
    if (Number(ipCount?.total || 0) >= VERIFICATION_IP_24H_LIMIT) throw new MarketDataError("当前网络在过去 24 小时内请求验证码次数较多，请稍后重试。", "verification_rate_limited", 429);
    const totalCount = await db.prepare("SELECT COUNT(*) AS total FROM email_verifications WHERE created_at > ?").bind(dayCutoff).first();
    if (Number(totalCount?.total || 0) >= limits.total && purpose === "unbind") throw new MarketDataError("解绑验证码发送名额暂时用尽，请稍后重试；如需立即停用提醒，请从已绑定邮箱联系 hello@tradeview.de5.net。", "verification_rate_limited", 429);
    throw new MarketDataError("新绑定验证码发送名额暂时用尽，请稍后重试。已绑定邮箱的提醒不受影响。", "verification_rate_limited", 429);
  }
  try {
    await sendEmail(env, email, verificationSubject(purpose), verificationText(email, code, purpose), verificationHtml(email, code, purpose));
  } catch (error) {
    await db.prepare("UPDATE email_verifications SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").bind(new Date().toISOString(), id).run();
    console.error("Verification email delivery failed", error);
    throw new MarketDataError("验证码暂时发送失败，请稍后重试。", "verification_delivery_failed", 503);
  }
  return json({ ok: true, verification_id: id, expires_at: expiresAt, message: "验证码已发送，请查收邮件。" });
}

async function verifyEmailAddress(request, env, purpose) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  const verificationId = String(body.verification_id || "").trim();
  const code = String(body.code || "").trim();
  if (!verificationId || !/^\d{6}$/.test(code)) throw new MarketDataError("请输入 6 位验证码。", "invalid_verification_code");
  const db = requireDatabase(env);
  const row = await db.prepare("SELECT * FROM email_verifications WHERE id = ? AND email = ? AND purpose = ?").bind(verificationId, email, purpose).first();
  if (!row || row.consumed_at) throw new MarketDataError("验证码无效或已使用，请重新发送。", "verification_invalid");
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new MarketDataError("验证码已过期，请重新发送。", "verification_expired");
  if (Number(row.attempts) >= VERIFICATION_MAX_ATTEMPTS) throw new MarketDataError("验证码尝试次数已用完，请重新发送。", "verification_attempts_exceeded");
  const expectedHash = await digestHex(code);
  if (expectedHash !== row.code_hash) {
    await db.prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL AND attempts < ?").bind(verificationId, VERIFICATION_MAX_ATTEMPTS).run();
    const updated = await db.prepare("SELECT attempts FROM email_verifications WHERE id = ?").bind(verificationId).first();
    const attempts = Number(updated?.attempts || VERIFICATION_MAX_ATTEMPTS);
    const left = Math.max(0, VERIFICATION_MAX_ATTEMPTS - attempts);
    throw new MarketDataError(`验证码不正确${left ? `，还可以尝试 ${left} 次。` : "，请重新发送。"}`, "verification_code_mismatch");
  }
  if (purpose === "bind" && (await emailBindingCapacity(env)).full) throw new MarketDataError("邮件提醒名额已满，正在增加中，请稍后重试。", "binding_capacity_full", 409);
  const consumed = await db.prepare("UPDATE email_verifications SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").bind(new Date().toISOString(), verificationId).run();
  if (!consumed.meta?.changes) throw new MarketDataError("验证码无效或已使用，请重新发送。", "verification_invalid");
  const completedAt = new Date().toISOString();
  if (purpose === "bind") {
    const activated = await db.prepare(ACTIVATE_SUBSCRIBER_SQL).bind(email, completedAt, emailBindingLimit(env)).run();
    if (!activated.meta?.changes) throw new MarketDataError("邮件提醒名额已满，正在增加中，请稍后重试。", "binding_capacity_full", 409);
  } else {
    await db.prepare("UPDATE subscribers SET active = 0 WHERE email = ?").bind(email).run();
  }
  let confirmationSent = true;
  try {
    await sendEmail(env, email, confirmationSubject(purpose), confirmationText(email, purpose), confirmationHtml(email, purpose));
  } catch (error) {
    confirmationSent = false;
    console.error(`Email ${purpose} confirmation failed`, error);
  }
  try {
    await maybeSendCapacityAlert(env);
  } catch (error) {
    console.error("Email binding capacity alert failed", error);
  }
  const action = purpose === "bind" ? "绑定" : "解绑";
  return json({ ok: true, email, confirmation_sent: confirmationSent, message: confirmationSent ? `邮箱${action}成功，确认邮件已发送。` : `邮箱${action}成功，但确认邮件发送失败，请稍后检查邮件服务。` });
}

function emailReadingContext(overview, data, event) {
  const neutral = Math.max(0, overview.available_assets - overview.risk_on_votes - overview.risk_off_votes);
  const names = { yahoo_chart: "Yahoo Finance", nasdaq_historical: "Nasdaq 历史行情" };
  const source = [...new Set(String(data.source).split(",").map((part) => names[part.trim().split(":").at(-1)] || "公开行情来源"))].join("、");
  const rule = `${overview.lookback} 个交易日比较 / ±${((overview.threshold ?? 0.015) * 100).toFixed(1)}% 投票门槛 / 连续 ${overview.confirm_days ?? 2} 个收盘日确认`;
  const votes = `成长 ${overview.risk_on_votes} 票 / 防御 ${overview.risk_off_votes} 票 / 中性 ${neutral} 票`;
  const exposure = ({ growth: "100%", transition: "50%", defensive: "0%" })[event?.relative_state || overview.state] || "相对状态对应的比例";
  const action = event?.type === "triggered" ? "下一交易日起，模型中的 QQQ 持仓比例设为 0%" : `下一交易日起，允许按相对状态设置模型中的 QQQ 持仓比例（${exposure}）`;
  return { source, rule, votes, action };
}

function emailText(overview, data, event = null) {
  const reading = emailReadingContext(overview, data, event);
  const pairs = overview.pairs.map((item) => `${item.ticker} / QQQ：${item.change === null ? "暂无数据" : `${(item.change * 100).toFixed(2)}%`}，${item.direction === "growth" ? "成长票" : item.direction === "defensive" ? "防御票" : "中性票"}`).join("\n");
  const eventLine = event ? [`QQQ 回撤防守：绝对防守${event.type === "triggered" ? "触发" : "解除"}`, `较近 15 个交易日最高收盘价：${event.drawdown === null ? "暂无" : `${(event.drawdown * 100).toFixed(2)}%`}`, reading.action, ""] : [];
  const english = [event ? `QQQ drawdown guard: ${event.type === "triggered" ? "triggered" : "recovered"}` : null, `Confirmed relative state: ${overview.state_label}`, `Close date: ${overview.date}`, `Settings: ${overview.lookback} trading-day comparison / ±${((overview.threshold ?? 0.015) * 100).toFixed(1)}% vote threshold / ${overview.confirm_days ?? 2} confirmation closes`, `Votes: ${overview.risk_on_votes} growth / ${overview.risk_off_votes} defensive`, `Directional score: ${overview.consensus === null ? "n/a" : overview.consensus.toFixed(3)}`, `Available pairs: ${overview.available_assets} / 3`, `QQQ close: ${overview.benchmark_price === null ? "n/a" : overview.benchmark_price.toFixed(2)}`, `Data range: ${overview.data_start} to ${overview.data_end}`, `Source: ${reading.source}`, "", `Open Pair Compass: ${PUBLIC_SITE_URL}`, "Public market research summary. This is not a trading instruction.", "", "中文版本 / Chinese version:"] .filter(Boolean);
  const chinese = [...eventLine, `已确认相对状态：${overview.state_label}`, `收盘数据日期：${overview.date}`, `计算设置：${reading.rule}`, `方向投票：${reading.votes}`, `方向倾向分数：${overview.consensus === null ? "暂无" : overview.consensus.toFixed(3)}`, "分数范围为 −1 到 +1，正值偏成长、负值偏防御，不是涨跌概率。", "状态需要连续确认，可能沿用上次方向，因此当天投票可以与已确认状态不同。", `可用配对：${overview.available_assets} / 3`, "", "比较周期内 ETF / QQQ 比值变化：", pairs, "", `QQQ 数据价格：${overview.benchmark_price === null ? "暂无" : overview.benchmark_price.toFixed(2)}`, `可用行情历史：${overview.data_start} 至 ${overview.data_end}`, `行情来源：${reading.source}`, "", `打开 Pair Compass 查看计算与记录：${PUBLIC_SITE_URL}`, "该邮件为公开行情研究摘要。模拟持仓比例不是交易指令，网站不会自动下单。"];
  return [...english, ...chinese].join("\n");
}

function emailHtml(overview, data, event = null) {
  const reading = emailReadingContext(overview, data, event);
  const rows = overview.pairs.map((item) => `<tr><td>${escapeHtml(item.ticker)} / QQQ</td><td>${item.change === null ? "暂无数据" : `${(item.change * 100).toFixed(2)}%`}</td><td>${item.direction === "growth" ? "成长票" : item.direction === "defensive" ? "防御票" : "中性票"}</td></tr>`).join("");
  const eventHtml = event ? `<p><strong>QQQ 回撤防守：绝对防守${event.type === "triggered" ? "触发" : "解除"}</strong><br>较近 15 个交易日最高收盘价：${event.drawdown === null ? "暂无" : `${(event.drawdown * 100).toFixed(2)}%`}<br>${escapeHtml(reading.action)}</p>` : "";
  const englishHtml = `<section><h2>Pair Compass research summary</h2>${event ? `<p><strong>QQQ drawdown guard: ${event.type === "triggered" ? "triggered" : "recovered"}</strong></p>` : ""}<p><strong>Confirmed relative state:</strong> ${escapeHtml(overview.state_label)}<br><strong>Close date:</strong> ${escapeHtml(overview.date)}<br><strong>Settings:</strong> ${overview.lookback} trading-day comparison / ±${((overview.threshold ?? 0.015) * 100).toFixed(1)}% / ${overview.confirm_days ?? 2} confirmation closes<br><strong>Votes:</strong> ${overview.risk_on_votes} growth / ${overview.risk_off_votes} defensive<br><strong>Available pairs:</strong> ${overview.available_assets} / 3<br><strong>QQQ close:</strong> ${overview.benchmark_price === null ? "n/a" : overview.benchmark_price.toFixed(2)}<br><strong>Data range:</strong> ${escapeHtml(overview.data_start)} to ${escapeHtml(overview.data_end)}<br><strong>Source:</strong> ${escapeHtml(reading.source)}</p><p><a href="${PUBLIC_SITE_URL}">Open Pair Compass</a></p></section><hr><section lang="zh-CN"><p><strong>中文版本 / Chinese version</strong></p>${eventHtml}<h2>已确认相对状态：${escapeHtml(overview.state_label)}</h2><p>收盘数据日期：${escapeHtml(overview.date)}<br>计算设置：${escapeHtml(reading.rule)}</p><p><strong>方向投票：</strong>${escapeHtml(reading.votes)}<br><strong>方向倾向分数：</strong>${overview.consensus === null ? "暂无" : overview.consensus.toFixed(3)}<br>可用配对：${overview.available_assets} / 3</p><h3>比较周期内 ETF / QQQ 比值变化</h3><table style="border-collapse:collapse"><tr><th style="padding-right:20px;text-align:left">配对</th><th style="padding-right:20px;text-align:left">比值变化</th><th style="text-align:left">方向票</th></tr>${rows}</table><p>QQQ 数据价格：${overview.benchmark_price === null ? "暂无" : overview.benchmark_price.toFixed(2)}<br>可用行情历史：${escapeHtml(overview.data_start)} 至 ${escapeHtml(overview.data_end)}<br>行情来源：${escapeHtml(reading.source)}</p><p><a href="${PUBLIC_SITE_URL}">打开 Pair Compass 查看计算与记录</a></p></section>`;
  return `<div style="font-family:Arial,'Microsoft YaHei',sans-serif;line-height:1.8;color:#1b2423">${englishHtml}<p style="color:#687a75;font-size:13px">Public market research summary. This is not a trading instruction. / 该邮件为公开行情研究摘要，不构成交易指令。</p></div>`;
}

function parseSenderAddress(value, settingName = "发件人配置") {
  const raw = String(value || "").trim();
  const match = raw.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  const email = (match ? match[2] : raw).trim();
  const name = (match ? match[1] : "Pair Compass").trim().replace(/^['"]|['"]$/g, "") || "Pair Compass";
  if (!emailPattern.test(email)) throw new MarketDataError(`发件人地址配置无效，请检查 ${settingName}。`, "notification_not_configured");
  return { name, email };
}

async function sendViaBrevo(env, sender, recipient, subject, textBody, htmlBody) {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ sender, to: [{ email: recipient }], subject, textContent: textBody, htmlContent: htmlBody }),
  });
  if (!response.ok) throw new Error(`Brevo 返回 HTTP ${response.status}`);
}

async function sendViaResend(env, recipient, subject, textBody, htmlBody, resendFrom) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: resendFrom, to: [recipient], subject, text: textBody, html: htmlBody }),
  });
  if (!response.ok) throw new Error(`Resend 返回 HTTP ${response.status}`);
}

async function sendViaCloudflareEmail(env, sender, recipient, subject, textBody) {
  const raw = `From: ${sender.email}\r\nTo: ${recipient}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${textBody}`;
  await env.SEND_EMAIL.send(new EmailMessage(sender.email, recipient, raw));
}

async function sendEmail(env, recipient, subject, textBody, htmlBody) {
  const providers = [];
  // Brevo is the primary route when configured. Resend and the optional
  // Cloudflare binding remain available as fallbacks for transient errors or
  // a provider quota being reached.
  if (env.BREVO_API_KEY) {
    const brevoFrom = env.BREVO_FROM_EMAIL || env.ALERT_FROM_EMAIL;
    providers.push(["Brevo", () => sendViaBrevo(env, parseSenderAddress(brevoFrom, "BREVO_FROM_EMAIL"), recipient, subject, textBody, htmlBody)]);
  }
  if (env.RESEND_API_KEY) {
    const resendFrom = env.RESEND_FROM_EMAIL || env.ALERT_FROM_EMAIL;
    providers.push(["Resend", () => sendViaResend(env, recipient, subject, textBody, htmlBody, resendFrom)]);
  }
  if (env.SEND_EMAIL && typeof globalThis.EmailMessage === "function") {
    const cloudflareFrom = env.CLOUDFLARE_FROM_EMAIL || env.ALERT_FROM_EMAIL || env.BREVO_FROM_EMAIL || env.RESEND_FROM_EMAIL;
    providers.push(["Cloudflare Email", () => sendViaCloudflareEmail(env, parseSenderAddress(cloudflareFrom, "CLOUDFLARE_FROM_EMAIL"), recipient, subject, textBody)]);
  }
  if (!providers.length) throw new MarketDataError("邮件服务尚未配置，请分别设置 BREVO_API_KEY + BREVO_FROM_EMAIL，或 RESEND_API_KEY + RESEND_FROM_EMAIL。", "notification_not_configured");

  const failures = [];
  for (const [name, send] of providers) {
    try {
      await send();
      return name;
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      console.error(`Email provider ${name} failed`, error);
    }
  }
  throw new Error(`邮件暂时无法发送，请稍后重试。${failures.length ? `（${failures.join("；")}）` : ""}`);
}

async function sendStateChangeEmails(env) {
  const db = requireDatabase(env);
  const p = { lookback: 30, threshold: 0.015, confirmDays: 2 };
  const data = await getValidData(env);
  const current = derivedResults(data, p).overview;
  const now = new Date().toISOString();
  const absoluteState = current.absolute_guard?.triggered ? "triggered" : current.absolute_guard?.ready ? "clear" : "unknown";
  const previousRelative = await db.prepare("SELECT state FROM model_state WHERE model_key = ?").bind(DEFAULT_MODEL_KEY).first();
  const previousAbsolute = await db.prepare("SELECT state FROM model_state WHERE model_key = ?").bind(ABSOLUTE_GUARD_MODEL_KEY).first();
  if (!previousRelative) await db.prepare("INSERT INTO model_state (model_key, state, as_of, updated_at) VALUES (?, ?, ?, ?)").bind(DEFAULT_MODEL_KEY, current.state, current.date, now).run();
  if (!previousAbsolute) await db.prepare("INSERT INTO model_state (model_key, state, as_of, updated_at) VALUES (?, ?, ?, ?)").bind(ABSOLUTE_GUARD_MODEL_KEY, absoluteState, current.date, now).run();
  const relativeChanged = Boolean(previousRelative && previousRelative.state !== current.state);
  const event = current.absolute_guard?.event || null;
  const absoluteChanged = Boolean(previousAbsolute && previousAbsolute.state !== absoluteState && event?.notifiable);
  const notifications = [];
  if (relativeChanged) notifications.push({ subject: `Relative state changed: ${current.state_label} / 相对状态变化`, event: null });
  if (absoluteChanged) notifications.push({ subject: `QQQ drawdown guard ${event.type === "triggered" ? "triggered" : "recovered"} / 绝对防守`, event });
  let recipientCount = 0;
  if (notifications.length) {
    const recipients = await db.prepare("SELECT email FROM subscribers WHERE active = 1").all();
    recipientCount = (recipients.results || []).length;
    for (const notification of notifications) {
      const textBody = emailText(current, data, notification.event);
      const htmlBody = emailHtml(current, data, notification.event);
      for (const row of recipients.results || []) await sendEmail(env, row.email, notification.subject, textBody, htmlBody);
    }
  }
  if (previousRelative && relativeChanged) await db.prepare("UPDATE model_state SET state = ?, as_of = ?, updated_at = ? WHERE model_key = ?").bind(current.state, current.date, now, DEFAULT_MODEL_KEY).run();
  if (previousAbsolute && previousAbsolute.state !== absoluteState) await db.prepare("UPDATE model_state SET state = ?, as_of = ?, updated_at = ? WHERE model_key = ?").bind(absoluteState, current.date, now, ABSOLUTE_GUARD_MODEL_KEY).run();
  return { changed: notifications.length > 0, recipients: recipientCount, relative_changed: relativeChanged, absolute_changed: absoluteChanged };
}

async function pruneVerificationHistory(env) {
  const cutoff = new Date(Date.now() - 30 * VERIFICATION_24H_MS).toISOString();
  await requireDatabase(env).prepare("DELETE FROM email_verifications WHERE created_at < ?").bind(cutoff).run();
}

async function addGoogleAnalytics(response, isHtml = false) {
  const contentType = response.headers.get("content-type") || "";
  if (response.status < 200 || response.status >= 300 || (!isHtml && !contentType.toLowerCase().includes("text/html"))) return response;
  const body = await response.text();
  // Keeping the tag in this one response layer avoids editing every static
  // page and prevents a future page that already contains the tag from
  // receiving a duplicate copy.
  const alreadyTagged = body.includes(`googletagmanager.com/gtag/js?id=${GOOGLE_ANALYTICS_ID}`) || body.includes(`gtag('config','${GOOGLE_ANALYTICS_ID}')`);
  if (alreadyTagged) return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  const headPattern = /<head(?:\s[^>]*)?>/i;
  if (!headPattern.test(body)) return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  const instrumented = body.replace(headPattern, (head) => `${head}${GOOGLE_ANALYTICS_TAG}`);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(instrumented, { status: response.status, statusText: response.statusText, headers });
}

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function isInsecureHttpRequest(request, url) {
  if (isLocalHost(url.hostname)) return false;
  if (url.protocol === "http:") return true;
  const forwardedProto = (request.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  if (forwardedProto === "http") return true;
  const cfVisitor = request.headers.get("cf-visitor") || "";
  if (cfVisitor.includes('"scheme":"http"')) return true;
  return false;
}

function withTransportHeaders(response, url) {
  if (isLocalHost(url.hostname) || url.protocol !== "https:") return response;
  const headers = new Headers(response.headers);
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const isHttp = isInsecureHttpRequest(request, url);
      const canonicalPath = ["GET", "HEAD"].includes(request.method) ? canonicalPublicPath(url.pathname) : null;
      if (isHttp || (canonicalPath !== null && canonicalPath !== url.pathname)) {
        url.protocol = "https:";
        if (canonicalPath !== null) url.pathname = canonicalPath;
        const redirectStatus = ["GET", "HEAD"].includes(request.method) ? 301 : 308;
        return new Response(null, {
          status: redirectStatus,
          headers: {
            "Location": url.toString(),
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
      if (url.pathname.startsWith("/api/")) return withTransportHeaders(await api(request, env), url);
      if (request.method === "GET" && PUBLIC_PAGE_PATHS.has(url.pathname)) {
        // Ask the Assets binding for the public path itself. With
        // run_worker_first enabled, fetching the internal .html filename can
        // produce a redirect back to the pretty path and loop forever.
        const assetUrl = new URL(url.pathname, request.url);
        assetUrl.search = url.search;
        return withTransportHeaders(await addGoogleAnalytics(await env.ASSETS.fetch(new Request(assetUrl, request)), true), url);
      }
      const isHtmlPath = request.method === "GET" && (url.pathname === "/" || url.pathname.endsWith(".html"));
      return withTransportHeaders(await addGoogleAnalytics(await env.ASSETS.fetch(request), isHtmlPath), url);
    } catch (error) {
      if (error instanceof MarketDataError) {
        const clientErrorCodes = new Set(["invalid_parameter", "invalid_email", "invalid_verification_code", "verification_invalid", "verification_expired", "verification_attempts_exceeded", "verification_code_mismatch"]);
        const status = error.status || (clientErrorCodes.has(error.code) ? 400 : 503);
        return json({ error: error.message, code: error.code }, status);
      }
      return json({ error: "服务暂时不可用，请稍后重试。", code: "worker_error" }, 503);
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(getValidData(env).then((data) => recordForwardObservation(env, data)).catch((error) => console.error("Forward observation capture failed", error)));
    if (new Date(controller.scheduledTime).getUTCHours() === 0) {
      ctx.waitUntil(pruneVerificationHistory(env).catch((error) => { console.error("Verification history cleanup failed", error); }));
    }
    ctx.waitUntil(maybeSendCapacityAlert(env).catch((error) => { console.error("Scheduled capacity alert failed", error); }));
    ctx.waitUntil(sendStateChangeEmails(env).catch((error) => { console.error("Scheduled signal email failed", error); }));
  },
};

export { calculateMetric, pairHistory, overview, derivedResults, verificationPayload, sensitivityPayload, recordForwardObservation, forwardObservations };
