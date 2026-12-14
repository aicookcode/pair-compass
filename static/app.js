const COLORS = { CGDV: "#12736f", VTV: "#b27b33", SCHD: "#c85d4d", strategy: "#12736f", signal_only: "#b27b33", benchmark: "#aab5b0" };
const UI_ENGLISH = document.documentElement.lang === "en";
const ui = (english, chinese) => UI_ENGLISH ? english : chinese;
const state = { overview: null, pairs: null, signals: null, backtest: null, health: null, verification: null };
let pairChartMode = "ratio";
let requestVersion = 0;
const AUTO_REFRESH_MS = 60 * 60 * 1000;
let bindingCapacityFull = false;
let emailRequestBusy = false;
let registrationInputTracked = false;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

function params() {
  return new URLSearchParams({
    lookback: $("#lookbackSelect").value,
    threshold: $("#thresholdSelect").value,
    confirm_days: $("#confirmSelect").value,
  });
}

function formatPct(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  const number = Number(value) * 100;
  return `${number >= 0 ? "+" : ""}${number.toFixed(digits)}%`;
}

function formatPrice(value) {
  if (value === null || value === undefined) return "—";
  return Number(value).toFixed(2);
}

function formatAllocation(value) {
  return value === null || value === undefined ? "—" : `${(Number(value) * 100).toFixed(1)}%`;
}

function displayState(stateName) {
  return UI_ENGLISH ? ({ growth: "Growth-leading", defensive: "Defensive-leading", transition: "Transition" }[stateName] || "Insufficient data") : ({ growth: "成长占优", defensive: "防御占优", transition: "过渡观察" }[stateName] || "数据不足");
}

function stateClass(stateName) {
  return stateName === "growth" ? "growth" : stateName === "defensive" ? "defensive" : "transition";
}

function setText(selector, value) { $(selector).textContent = value; }

// The Worker keeps a precise ticker:provider audit string for diagnostics.
// The dashboard translates it into a compact, human-readable source label so
// implementation identifiers never leak into the user-facing interface.
const PROVIDER_LABELS = {
  yahoo_chart: "Yahoo Finance",
  nasdaq_historical: "Nasdaq 历史数据",
  stooq: "Stooq",
};

const TICKER_LABELS = { QQQ: "QQQ", CGDV: "CGDV", VTV: "VTV", SCHD: "SCHD" };

function formatSource(source) {
  if (!source || source === "unavailable") return { label: "暂无可用行情源", detail: "行情源暂不可用" };
  const groups = new Map();
  String(source).split(",").map((part) => part.trim()).filter(Boolean).forEach((part) => {
    const [ticker, provider] = part.split(":");
    const providerLabel = PROVIDER_LABELS[provider] || provider || "行情接口";
    if (!groups.has(providerLabel)) groups.set(providerLabel, []);
    groups.get(providerLabel).push(TICKER_LABELS[ticker] || ticker || "资产");
  });
  const entries = [...groups.entries()];
  const label = entries.map(([provider]) => provider).join(" + ");
  const detail = entries.map(([provider, tickers]) => `${provider}（${tickers.join("、")}）`).join(" · ");
  return { label: label || "行情接口", detail: detail || "行情接口" };
}

function showToast(message, tone = "info") {
  const toast = $("#toast");
  toast.textContent = message;
  toast.className = `toast ${tone} show`;
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("show"), 4600);
}

function setResearchVisible(visible) {
  const surface = $("#researchSurface");
  surface.dataset.state = visible ? "ready" : "loading";
  surface.setAttribute("aria-busy", String(!visible));
  $("#researchContent").inert = !visible;
  if (!visible) {
    setText("#dataAlertTitle", "正在读取收盘数据");
    setText("#dataAlertMessage", "正在核对数据来源、日期和完整性，请稍候。");
    $("#dataAlert").hidden = false;
    $("#retryDataButton").hidden = true;
  }
}

function showDataAlert(title, message) {
  setResearchVisible(false);
  $("#researchSurface").dataset.state = "error";
  $("#researchSurface").setAttribute("aria-busy", "false");
  setText("#dataAlertTitle", title);
  setText("#dataAlertMessage", message);
  $("#dataAlert").hidden = false;
  $("#retryDataButton").hidden = false;
}

function setBindingCapacity(full) {
  bindingCapacityFull = Boolean(full);
  $("#emailCapacityNotice").hidden = false;
  $("#emailCapacityNotice").textContent = bindingCapacityFull ? "邮件提醒名额已满，正在增加中，请稍后重试。已绑定邮箱的提醒和解绑功能不受影响。" : "邮箱绑定与解绑均需验证码验证；请留意下方操作结果。";
  $("#emailCapacityNotice").classList.toggle("capacity-full", bindingCapacityFull);
  $("#bindEmailButton").disabled = bindingCapacityFull || emailRequestBusy;
}

async function checkEmailNotificationStatus({ quiet = false } = {}) {
  try {
    const response = await fetch("/api/notifications/status");
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "邮箱提醒状态读取失败");
    if (body.capacity) setBindingCapacity(body.capacity.full);
    if (!body.configured) {
      setEmailStatus("邮箱提醒服务尚未完成部署配置；研究页面仍可继续浏览。", "error");
      setEmailBadge("服务未配置", "error");
    } else if (body.capacity?.full && !quiet && !emailVerification.purpose) {
      setEmailStatus("邮件提醒名额已满，正在增加中，请稍后重试。已绑定邮箱仍可正常解绑。", "error");
      setEmailBadge("名额已满", "error");
    } else if (!body.capacity?.full && !quiet && $("#emailStateBadge").textContent === "名额已满") {
      setEmailStatus("邮件提醒绑定现已开放。输入邮箱后选择绑定或解绑。", "info");
      setEmailBadge("可绑定", "neutral");
    }
  } catch (error) {
    if (!quiet) {
      setEmailStatus("邮箱提醒服务暂时不可用，请稍后再试；研究页面仍可继续浏览。", "error");
      setEmailBadge("服务检查失败", "error");
    }
    console.debug("Email notification status unavailable", error);
  }
}

const emailVerification = { purpose: null, email: null, verificationId: null, expiresAt: null, countdownTimer: null };

function setEmailStatus(message, tone = "info") {
  const status = $("#emailStatus");
  status.textContent = message;
  status.className = `email-status ${tone}`;
}

function setEmailBadge(label, tone = "neutral") {
  const badge = $("#emailStateBadge");
  badge.textContent = label;
  badge.className = `email-state-badge ${tone}`;
}

function clearEmailCountdown() {
  window.clearInterval(emailVerification.countdownTimer);
  emailVerification.countdownTimer = null;
}

function updateEmailCountdown() {
  const countdown = $("#emailVerificationCountdown");
  if (!emailVerification.expiresAt) return;
  const remaining = Math.max(0, emailVerification.expiresAt - Date.now());
  if (!remaining) {
    countdown.textContent = "验证码已过期，请重新发送";
    countdown.classList.add("expired");
    clearEmailCountdown();
    return;
  }
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);
  countdown.textContent = `有效期还剩 ${minutes}:${String(seconds).padStart(2, "0")}`;
  countdown.classList.remove("expired");
}

function startEmailCountdown(expiresAt) {
  clearEmailCountdown();
  emailVerification.expiresAt = expiresAt;
  updateEmailCountdown();
  emailVerification.countdownTimer = window.setInterval(updateEmailCountdown, 1000);
}

function resetEmailVerification() {
  clearEmailCountdown();
  emailVerification.purpose = null;
  emailVerification.email = null;
  emailVerification.verificationId = null;
  emailVerification.expiresAt = null;
}

async function requestEmailVerification(purpose) {
  if (purpose === "bind" && bindingCapacityFull) {
    setEmailStatus("邮件提醒名额已满，正在增加中，请稍后重试。", "error");
    return;
  }
  const email = $("#alertEmail").value.trim();
  if (!email) {
    setEmailStatus(ui("Enter your email address before choosing bind or unbind.", "请先输入邮箱地址，再选择绑定或解绑。"), "error");
    $("#alertEmail").focus();
    return;
  }
  const button = purpose === "bind" ? $("#bindEmailButton") : $("#unbindEmailButton");
  const otherButton = purpose === "bind" ? $("#unbindEmailButton") : $("#bindEmailButton");
  const originalLabel = button.textContent;
  emailRequestBusy = true;
  button.disabled = true;
  otherButton.disabled = true;
  button.textContent = "发送中…";
  setEmailBadge("正在发送", "loading");
  setEmailStatus(`正在向 ${email} 发送${purpose === "bind" ? "绑定" : "解绑"}验证码…`, "loading");
  try {
    const response = await fetch(`/api/notifications/${purpose}/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
    const body = await response.json();
    if (!response.ok) {
      const error = new Error(body.error || "验证码发送失败");
      error.code = body.code;
      throw error;
    }
    if (purpose === "bind") trackEvent("registration_start", { method: "email_verification" });
    emailVerification.purpose = purpose;
    emailVerification.email = email;
    emailVerification.verificationId = body.verification_id;
    const expiresAt = Date.parse(body.expires_at || "") || Date.now() + 10 * 60 * 1000;
    startEmailCountdown(expiresAt);
    setText("#emailVerificationTitle", purpose === "bind" ? "完成邮箱绑定" : "完成邮箱解绑");
    setText("#emailVerificationHint", `验证码已发送到 ${email}，请查收收件箱或垃圾邮件。`);
    $("#emailVerificationPanel").hidden = false;
    $("#emailVerificationCode").value = "";
    $("#emailVerificationCode").focus();
    setEmailBadge("等待验证", "loading");
    setEmailStatus(`验证码已发送到 ${email}。请在上方验证码框输入邮件中的 6 位数字，完成${purpose === "bind" ? "绑定" : "解绑"}。`, "success");
    showToast("验证码已发送，请在邮箱提醒卡片内完成验证", "success");
  } catch (error) {
    if (error.code === "binding_capacity_full") setBindingCapacity(true);
    setEmailBadge("需要处理", "error");
    setEmailStatus(error.message || "验证码发送失败，请稍后重试。", "error");
    showToast(error.message || "验证码发送失败，请稍后重试", "error");
  } finally {
    emailRequestBusy = false;
    button.disabled = purpose === "bind" && bindingCapacityFull;
    otherButton.disabled = purpose === "unbind" && bindingCapacityFull;
    button.textContent = originalLabel;
  }
}

async function verifyEmailAddress() {
  const { purpose, email, verificationId } = emailVerification;
  const code = $("#emailVerificationCode").value.trim();
  if (!purpose || !email || !verificationId) { setEmailStatus("请先获取验证码，再输入验证码。", "error"); return; }
  if (!/^\d{6}$/.test(code)) { setEmailStatus("请输入邮件中的 6 位数字验证码。", "error"); $("#emailVerificationCode").focus(); return; }
  const button = $("#verifyEmailButton");
  const originalLabel = button.textContent;
  button.disabled = true;
  setEmailBadge("正在验证", "loading");
  setEmailStatus(`正在验证 ${email} 的${purpose === "bind" ? "绑定" : "解绑"}请求…`, "loading");
  button.textContent = "验证中…";
  try {
    const response = await fetch(`/api/notifications/${purpose}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, verification_id: verificationId, code }) });
    const body = await response.json();
    if (!response.ok) {
      const error = new Error(body.error || "验证码验证失败");
      error.code = body.code;
      throw error;
    }
    $("#emailVerificationPanel").hidden = true;
    resetEmailVerification();
    const successLabel = purpose === "bind" ? "已绑定 · 提醒已开启" : "已解绑 · 不发送提醒";
    setEmailBadge(successLabel, "success");
    setEmailStatus(body.message || (purpose === "bind" ? "邮箱绑定成功，确认邮件已发送，请查收。" : "邮箱解绑成功，确认邮件已发送，请查收。"), "success");
    try { purpose === "bind" ? window.localStorage.setItem("pair-compass-alert-email", email) : window.localStorage.removeItem("pair-compass-alert-email"); } catch (error) { console.debug("Email storage unavailable", error); }
    showToast(purpose === "bind" ? "邮箱绑定成功，确认邮件已发送" : "邮箱解绑成功，确认邮件已发送", "success");
    if (purpose === "bind") trackEvent("registration_complete", { method: "email_verification" });
    checkEmailNotificationStatus({ quiet: true });
  } catch (error) {
    if (error.code === "binding_capacity_full") setBindingCapacity(true);
    setEmailBadge("需要重试", "error");
    setEmailStatus(error.message || "验证码验证失败，请稍后重试。", "error");
    showToast(error.message || "验证码验证失败，请稍后重试", "error");
  }
  finally { button.disabled = false; button.textContent = originalLabel; }
}

function resendEmailVerification() {
  if (emailVerification.purpose) requestEmailVerification(emailVerification.purpose);
}

function hideDataAlert() {
  $("#dataAlert").hidden = true;
  setResearchVisible(true);
}

function signalStorageKey() {
  return `pair-compass-signal:${params().toString()}`;
}

function notifyNewSignal(overview, absoluteEvent = null) {
  const message = absoluteEvent
    ? `${absoluteEvent.date}：${absoluteEvent.type === "triggered" ? "绝对防守触发，模型从下一交易日起暂停 QQQ 持仓" : "绝对防守解除，模型从下一交易日起按相对状态设置 QQQ 持仓"}`
    : `${overview.date}：${overview.state_label}`;
  showToast(`新信号：${message}`);
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification("Pair Compass 新信号", { body: message, tag: "pair-compass-signal" }); } catch (error) { console.debug("Browser notification unavailable", error); }
  }
}

function checkSignalChange(overview, shouldNotify) {
  let previous = null;
  try { previous = JSON.parse(window.localStorage.getItem(signalStorageKey()) || "null"); } catch (error) { console.debug("Signal state storage unavailable", error); }
  const currentEvent = overview.absolute_guard?.event || null;
  const eventKey = currentEvent ? `${currentEvent.type}:${currentEvent.date}` : null;
  const previousState = typeof previous === "string" ? previous : previous?.state;
  const previousEventKey = typeof previous === "object" ? previous?.eventKey : null;
  if (shouldNotify && previousState && previousState !== overview.state) notifyNewSignal(overview);
  if (shouldNotify && eventKey && eventKey !== previousEventKey && currentEvent.notifiable) notifyNewSignal(overview, currentEvent);
  try { window.localStorage.setItem(signalStorageKey(), JSON.stringify({ state: overview.state, eventKey })); } catch (error) { console.debug("Signal state storage unavailable", error); }
}

async function loadDashboard({ silent = false, trigger = "initial" } = {}) {
  const version = ++requestVersion;
  if (trigger !== "initial" && !silent) trackEvent("analysis_submit", { trigger });
  renderVotingGuide();
  setText("#votingRealExample", "正在读取当前设置对应的真实案例…");
  const query = params().toString();
  $("#dataStatus").textContent = silent ? "正在检查收盘数据" : "正在读取收盘数据";
  if (!silent) setResearchVisible(false);
  const fetchJson = async (url) => {
    const response = await fetch(url);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
    return body;
  };
  try {
    const dashboard = await fetchJson(`/api/dashboard?${query}`);
    if (version !== requestVersion) return;
    const { overview, pairs, signals, backtest, health, verification } = dashboard;
    if (!health.available) throw new Error("行情接口没有返回完整且有效的数据。");
    const hadOverview = Boolean(state.overview);
    Object.assign(state, { overview, pairs, signals, backtest, health, verification });
    checkSignalChange(overview, hadOverview || silent);
    hideDataAlert();
    renderOverview();
    renderPairChart();
    renderAssets();
    renderTimeline();
    renderBacktest();
    renderVerification();
    $("#sensitivityResult").textContent = "点击计算，比较当前设置附近的参数。";
    $("#researchExport").href = `/api/research/export?${query}&language=en`;
    const source = formatSource(health.source);
    setText("#healthText", `行情源：${source.detail} · ${health.rows.toLocaleString()} 个交易日 · 更新 ${health.last_updated}`);
    $("#rangeHint").textContent = `${source.label} · 回测区间见下方`;
    $("#dataStatus").textContent = `收盘数据 · ${source.label} · 截至 ${health.last_updated}`;
    if (trigger !== "auto_refresh") trackEvent("view_results", { trigger, state: overview.state, data_date: health.last_updated });
  } catch (error) {
    if (version !== requestVersion) return;
    $("#dataStatus").textContent = "数据读取失败";
    showDataAlert("暂时无法获取行情", "行情接口没有返回完整且有效的数据。请稍后点击“重新获取”，或查看数据完整性状态。");
    setText("#votingRealExample", "真实案例暂不可用。上方展示的是所选设置的投票规则，行情恢复后可核对实际结果。");
    showToast("当前没有可验证的行情数据");
    console.error(error);
  }
}

function researchTable(headers, rows) {
  return `<table class="research-table"><thead><tr>${headers.map((label) => `<th scope="col">${label}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function renderVerification() {
  const data = state.verification;
  if (!data) {
    setText("#verificationContext", "暂时无法读取计算复核数据，请稍后重试。");
    return;
  }
  const precise = (value) => value == null ? "—" : Number(value).toFixed(4);
  setText("#verificationContext", UI_ENGLISH ? `Live market example: ${data.prior_date} → ${data.as_of}, ${data.parameters.lookback} trading days apart. Price basis: ${data.price_basis}. The page shows four decimals; download raw JSON for full precision.` : `真实行情案例：${data.prior_date} → ${data.as_of}，相隔 ${data.parameters.lookback} 个交易日。价格处理方式：${data.price_basis}。页面显示四位小数；下载原始数据（JSON）可查看完整精度。`);
  $("#verificationTable").innerHTML = researchTable(UI_ENGLISH ? ["Pair", `ETF price<br>${data.prior_date} → ${data.as_of}`, "QQQ close (same dates)", "Raw ratio (same dates)", "Window change / vote"] : ["配对", `ETF 价格<br>${data.prior_date} → ${data.as_of}`, "QQQ 价格（同期）", "原始比值（同期）", "周期内变化 / 方向票"], data.rows.map((row) => [
    `${row.ticker} / QQQ`, `${precise(row.asset_prior)}<br>${precise(row.asset_now)}`, `${precise(row.qqq_prior)}<br>${precise(row.qqq_now)}`, `${precise(row.ratio_prior)}<br>${precise(row.ratio_now)}`, `${formatPct(row.change, 2)}<br>${({ growth: "成长", defensive: "防御", neutral: "中性", unavailable: "数据不足" })[row.vote]}`,
  ]));
  $("#confirmationProof").innerHTML = researchTable(["收盘日", "成长票 / 防御票", "确认后的相对状态"], data.confirmation.map((row) => [row.date, `${row.growth_votes} / ${row.defensive_votes}`, displayState(row.state)]));
  setText("#recalculationResult", "点击复算，独立使用四个价格计算每个配对，再对照方向票。");
}

function trackEvent(name, extra = {}) {
  if (typeof window.gtag !== "function") return;
  window.gtag("event", name, { ...extra, page_type: "research_dashboard" });
}

function trackResearchEvent(name, extra = {}) {
  trackEvent(name, { ...extra, lookback: Number($("#lookbackSelect").value), threshold: Number($("#thresholdSelect").value), confirm_days: Number($("#confirmSelect").value) });
}

function recalculateVerification() {
  const data = state.verification;
  if (!data) return;
  let verified = true;
  const results = data.rows.map((row) => {
    if (![row.asset_now, row.asset_prior, row.qqq_now, row.qqq_prior].every((price) => Number.isFinite(price) && price > 0)) { verified = false; return `${row.ticker}：缺少有效价格`; }
    const result = (row.asset_now / row.asset_prior) / (row.qqq_now / row.qqq_prior) - 1;
    const vote = result <= -data.parameters.threshold ? "growth" : result >= data.parameters.threshold ? "defensive" : "neutral";
    const error = Math.abs(result - row.change);
    verified &&= error < 1e-10 && vote === row.vote;
    return UI_ENGLISH
      ? `${row.ticker}: (${row.asset_now} ÷ ${row.asset_prior}) ÷ (${row.qqq_now} ÷ ${row.qqq_prior}) − 1 = ${formatPct(result, 2)}, error ${error.toExponential(1)}`
      : `${row.ticker}：(${row.asset_now} ÷ ${row.asset_prior}) ÷ (${row.qqq_now} ÷ ${row.qqq_prior}) − 1 = ${formatPct(result, 2)}，误差 ${error.toExponential(1)}`;
  });
  const summary = UI_ENGLISH
    ? `${verified ? "The three price calculations match the backend votes." : "The recalculation found a difference; download the raw data to investigate."}\n${results.join("\n")}\nThis verifies pair changes and votes; the final state also depends on confirmation and the previously confirmed state.`
    : `${verified ? "三组价格复算与后台方向票一致。" : "复算发现差异，请下载原始数据核对。"}\n${results.join("\n")}\n复算验证的是配对变化与方向票；最终状态还需结合连续确认和此前已确认状态。`;
  setText("#recalculationResult", summary);
  trackResearchEvent("research_recalculate", { verified });
}

async function loadSensitivity() {
  const version = requestVersion;
  const button = $("#sensitivityButton");
  button.disabled = true;
  setText("#sensitivityResult", ui("Comparing nearby settings on the same snapshot…", "正在计算同一份行情的邻近参数…"));
  try {
    const response = await fetch(`/api/research/sensitivity?${params()}`);
    const data = await response.json();
    if (version !== requestVersion) return;
    if (!response.ok) throw new Error(data.error || "暂时无法完成参数对照");
    const headers = UI_ENGLISH ? ["Adjustment", "Lookback / threshold / confirmation", "Confirmed state", "Growth / defensive / neutral votes", "Direction switches"] : ["调整项目", "比较周期 / 投票门槛 / 确认天数", "已确认状态", "成长 / 防御 / 中性票", "方向切换次数"];
    const period = UI_ENGLISH ? `${data.period_start} to ${data.as_of} · ${data.trading_days} trading days. The count includes only switches between confirmed growth and defensive directions.` : `${data.period_start} 至 ${data.as_of} · ${data.trading_days} 个交易日。次数只统计区间内成长与防御两种已确认方向之间的切换。`;
    $("#sensitivityResult").innerHTML = `<p>${period}</p><div class="research-table-wrap">${researchTable(headers, data.rows.map((row) => [row.label, UI_ENGLISH ? `${row.lookback} sessions / ±${(row.threshold * 100).toFixed(1)}% / ${row.confirm_days} confirmations` : `${row.lookback} 日 / ±${(row.threshold * 100).toFixed(1)}% / ${row.confirm_days} 日`, displayState(row.state), `${row.growth_votes} / ${row.defensive_votes} / ${Math.max(0, 3 - row.growth_votes - row.defensive_votes)}`, row.confirmed_direction_changes]))}</div>`;
    trackResearchEvent("research_sensitivity");
  } catch (error) { if (version === requestVersion) setText("#sensitivityResult", error.message || "参数对照暂时不可用，请重试。"); }
  finally { button.disabled = false; }
}

async function loadForwardObservations() {
  const button = $("#forwardButton");
  button.disabled = true;
  setText("#forwardResult", "正在读取已保存的收盘观察…");
  try {
    const response = await fetch("/api/research/observations");
    const data = await response.json();
    if (!response.ok || !data.available) throw new Error(data.message || "观察记录暂时不可用");
    $("#forwardResult").innerHTML = data.records.length
      ? UI_ENGLISH
        ? `<p>${data.records.length} actual close records · default 30-session comparison, ±1.5% threshold and two confirmations. Times are shown in Beijing time. Download raw data to inspect prices, rules and the checksum.</p><div class="research-table-wrap">${researchTable(["Close date", "First saved time", "Confirmed state", "QQQ drawdown guard", "Next-session simulated QQQ exposure"], data.records.map((row) => [row.signal_date, new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" }).format(new Date(row.captured_at)), displayState(row.state), row.absolute_guard_triggered ? "Drawdown guard active" : "Follow relative state", `${row.next_session_qqq_exposure * 100}%`]))}</div>`
        : `<p>${data.records.length} 条实际收盘记录 · 使用默认 30 日比较、±1.5% 门槛、连续 2 日确认。记录时间为北京时间。下载原始数据可查看当时的价格、规则和用于检查数据是否变化的校验码。</p><div class="research-table-wrap">${researchTable(["收盘日", "首次保存时间", "已确认状态", "QQQ 回撤防守", "下一交易日模型中的 QQQ 持仓比例"], data.records.map((row) => [row.signal_date, new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" }).format(new Date(row.captured_at)), displayState(row.state), row.absolute_guard_triggered ? "绝对防守生效" : "按相对状态设置持仓", `${row.next_session_qqq_exposure * 100}%`]))}</div>`
      : "尚无已保存的每日记录。系统会从上线后的有效收盘开始积累，不补写更早日期的结果。请在后续收盘后查看；少量记录还不足以评价长期表现。";
    trackResearchEvent("research_forward_view", { records: data.records.length });
  } catch (error) { setText("#forwardResult", error.message || "观察记录暂时不可用，请重试。"); }
  finally { button.disabled = false; }
}

function renderOverview() {
  const data = state.overview;
  const pill = $("#stateLabel");
  pill.textContent = data.state_label;
  pill.className = `state-pill ${stateClass(data.state)}`;
  setText("#asOfDate", `截至 ${data.date}`);
  const titles = {
    growth: "已确认 QQQ 相对占优",
    defensive: "已确认防御 ETF 相对占优",
    transition: "正在等待方向确认",
  };
  const descriptions = {
    growth: "最近一次完成三票同向、连续确认的结果偏向 QQQ。请结合当天投票和 QQQ 回撤防守一起看。",
    defensive: "最近一次完成三票同向、连续确认的结果偏向防御 ETF。相对占优也可能发生在两类资产同时下跌时。",
    transition: "尚未形成初次确认，或反向三票仍在等待连续确认。过渡状态与单个配对的中性票是两回事。",
  };
  setText("#statusTitle", titles[data.state]);
  const carriedState = (data.state === "growth" || data.state === "defensive") && data.risk_on_votes < 3 && data.risk_off_votes < 3;
  setText("#statusDescription", `${descriptions[data.state] || ""}${carriedState ? " 当天投票还不足以确认新方向，因此沿用上次状态；当天倾向与已确认状态可以不同。" : ""}`);
  const guard = data.absolute_guard || {};
  const guardLabel = $("#absoluteGuardLabel");
  guardLabel.textContent = guard.label || "数据不足";
  guardLabel.className = `guard-pill ${guard.triggered ? "active" : guard.ready ? "clear" : "pending"}`;
  const guardTitle = guard.triggered
    ? `${guard.relative_state_label || data.state_label}期间已触发绝对防守`
    : guard.ready
      ? "绝对防守条件未触发"
      : "绝对防守尚未具备足够历史数据";
  setText("#absoluteGuardTitle", guardTitle);
  const drawdown = guard.drawdown === null || guard.drawdown === undefined ? "—" : formatPct(guard.drawdown);
  const streak = guard.recovery_streak ? `；恢复条件已连续满足 ${guard.recovery_streak} / ${guard.reentry_confirmation_days} 个收盘日` : "";
  setText("#absoluteGuardDetail", guard.triggered
    ? `${drawdown}（较近 ${guard.window} 个交易日最高收盘价）；${guard.next_day_action}${streak}`
    : guard.ready
      ? `${drawdown}（较近 ${guard.window} 个交易日最高收盘价）；${guard.next_day_action}${streak}`
      : guard.next_day_action);
  setText("#qqqPrice", formatPrice(data.benchmark_price));
  const thresholdLabel = `${(data.threshold * 100).toFixed(1).replace(/\.0$/, "")}%`;
  setText("#modelState", `${data.lookback} 日 / ±${thresholdLabel} / ${data.confirm_days} 日确认`);
  setText("#consensusValue", data.consensus === null ? "—" : `${data.consensus > 0 ? "+" : ""}${data.consensus.toFixed(2)}`);
  setText("#consensusHint", `${data.consensus > 0 ? "当天偏成长" : data.consensus < 0 ? "当天偏防御" : "两类方向票数相同"} · 范围 −1～+1，不是概率`);
  setText("#votesValue", `${data.risk_on_votes} : ${data.risk_off_votes}`);
  const neutralVotes = Math.max(0, data.available_assets - data.risk_on_votes - data.risk_off_votes);
  setText("#votesHint", `成长 : 防御 · 中性 ${neutralVotes} 票`);
  $("#votesValue").setAttribute("aria-label", `成长 ${data.risk_on_votes} 票，防御 ${data.risk_off_votes} 票，中性 ${neutralVotes} 票`);
  const example = data.pairs.find((pair) => pair.direction === "neutral") || data.pairs[0];
  const direction = { growth: "成长", defensive: "防御", neutral: "中性" }[example.direction];
  setText("#votingRealExample", `${data.date} 真实案例：${example.ticker} / QQQ 的 ${data.lookback} 日比值变化为 ${formatPct(example.change, 2)}，在当前 ±${thresholdLabel} 门槛下记为${direction}票。页面上的百分比经过四舍五入，边界判断使用原始精度。`);
  setText("#assetsValue", `${data.available_assets} / 3`);
  setText("#rangeValue", `${data.data_start.slice(0, 4)}–${data.data_end.slice(0, 4)}`);
  setText("#windowCaption", `近 ${data.lookback} 日比值变化`);
}

function renderVotingGuide() {
  const lookback = $("#lookbackSelect").value;
  const magnitude = (Number($("#thresholdSelect").value) * 100).toFixed(1).replace(/\.0$/, "");
  setText("#votingWindow", `比较防御 ETF / QQQ 比值在 ${lookback} 个交易日内的变化。`);
  setText("#growthVoteRule", `≤ −${magnitude}%：成长票`);
  setText("#neutralVoteRule", `−${magnitude}% < 变化 < +${magnitude}%：中性票`);
  setText("#defensiveVoteRule", `≥ +${magnitude}%：防御票`);
}

function renderAssets() {
  const data = state.overview;
  const container = $("#assetRows");
  container.innerHTML = data.pairs.map((item) => {
    const magnitude = item.change === null ? 0 : Math.min(Math.abs(item.change) / 0.12 * 100, 100);
    const directionLabel = item.direction === "growth" ? "成长" : item.direction === "defensive" ? "防御" : "中性";
    return `<div class="asset-row pair-reading">
      <div class="pair-reading-head"><strong class="asset-symbol">${item.ticker} / QQQ</strong><span class="asset-change ${item.direction}" title="${directionLabel}方向">${formatPct(item.change)}</span></div>
    <div class="pair-reading-values"><span>ETF 价格 <strong>${formatPrice(item.asset_price)}</strong></span><span>价格比值 <strong>${item.ratio === null ? "—" : Number(item.ratio).toFixed(4)}</strong></span></div>
      <div class="pair-reading-foot"><span class="asset-bar"><span class="${item.direction}" style="width:${magnitude}%"></span></span><span>${data.lookback} 日比值变化</span></div>
    </div>`;
  }).join("");
}

function svgElement(tag, attributes = {}) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, value));
  return element;
}

function tooltipValue(value, name) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return `${name}  —`;
  const labels = { strategy: "相对状态 + 回撤防守", signal_only: "仅按相对状态", benchmark: "持续持有 QQQ", CGDV: "CGDV", VTV: "VTV", SCHD: "SCHD", QQQ: "QQQ" };
  return `${labels[name] || name}  ${Number(value).toFixed(2)}`;
}

function drawLineChart(svg, points, series, options = {}) {
  const width = Math.max(svg.parentElement.clientWidth, 360);
  const height = options.height || 290;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.innerHTML = "";
  const wrapper = svg.parentElement;
  wrapper.querySelectorAll(".chart-tooltip").forEach((node) => node.remove());
  if (!points.length) return;
  // Keep the first and last trading-day points away from the SVG edge. This
  // gives the cursor a real target at both ends instead of placing the final
  // point under the browser's clipping/scroll boundary.
  const edgePadding = Number.isFinite(Number(options.edgePadding)) ? Number(options.edgePadding) : 48;
  const pad = { left: edgePadding, right: edgePadding, top: 13, bottom: 25 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const isNumeric = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
  const values = series.flatMap((name) => points.map((point) => point.values[name]).filter(isNumeric).map(Number));
  if (Number.isFinite(options.referenceValue)) values.push(options.referenceValue);
  if (!values.length) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(max - min, 0.05);
  const lo = min - span * 0.12;
  const hi = max + span * 0.12;
  const x = (index) => pad.left + (index / Math.max(points.length - 1, 1)) * plotWidth;
  const y = (value) => pad.top + ((hi - value) / (hi - lo)) * plotHeight;
  const grid = svgElement("g", { class: "chart-grid" });
  for (let i = 0; i < 4; i += 1) {
    const value = lo + ((hi - lo) * i) / 3;
    const yy = y(value);
    grid.appendChild(svgElement("line", { x1: pad.left, y1: yy, x2: width - pad.right, y2: yy, stroke: "#e5e9e5", "stroke-width": 1 }));
    const label = svgElement("text", { x: 0, y: yy + 4, fill: "#71868d", "font-size": 12 });
    label.textContent = options.axisFormat ? options.axisFormat(value) : value.toFixed(0);
    grid.appendChild(label);
  }
  svg.appendChild(grid);
  if (Number.isFinite(options.referenceValue)) svg.appendChild(svgElement("line", { x1: pad.left, y1: y(options.referenceValue), x2: width - pad.right, y2: y(options.referenceValue), stroke: "#8fa5ad", "stroke-width": 1.2, "stroke-dasharray": "5 4" }));
  series.forEach((name) => {
    let path = "";
    let hasPrevious = false;
    points.forEach((point, index) => {
      const value = point.values[name];
      if (!isNumeric(value)) {
        hasPrevious = false;
        return;
      }
      path += `${hasPrevious ? "L" : "M"}${x(index).toFixed(1)},${y(Number(value)).toFixed(1)} `;
      hasPrevious = true;
    });
    const color = COLORS[name] || (name === "strategy" ? "#12736f" : "#aab5b0");
    svg.appendChild(svgElement("path", { d: path, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    const validIndexes = points.map((point, index) => isNumeric(point.values[name]) ? index : null).filter((index) => index !== null);
    if (validIndexes.length) {
      const firstIndex = validIndexes[0];
      const lastIndex = validIndexes.at(-1);
      [firstIndex, lastIndex].forEach((index) => {
        svg.appendChild(svgElement("circle", { cx: x(index), cy: y(Number(points[index].values[name])), r: 2.8, fill: color, stroke: "#fff", "stroke-width": 1.2, class: "chart-endpoint" }));
      });
    }
  });
  const firstLabel = svgElement("text", { x: pad.left, y: height - 5, fill: "#71868d", "font-size": 12 });
  firstLabel.textContent = points[0].date.slice(0, 7);
  svg.appendChild(firstLabel);
  const lastLabel = svgElement("text", { x: width - pad.right, y: height - 5, fill: "#71868d", "font-size": 12, "text-anchor": "end" });
  lastLabel.textContent = points[points.length - 1].date.slice(0, 7);
  svg.appendChild(lastLabel);

  const cursor = svgElement("g", { class: "chart-cursor", visibility: "hidden", "pointer-events": "none" });
  const cursorLine = svgElement("line", { y1: pad.top, y2: height - pad.bottom, stroke: "#344744", "stroke-width": 1, "stroke-dasharray": "3 3" });
  cursor.appendChild(cursorLine);
  const cursorDots = {};
  series.forEach((name) => {
    cursorDots[name] = svgElement("circle", { r: 3.5, fill: COLORS[name] || (name === "strategy" ? "#12736f" : "#aab5b0"), stroke: "#fff", "stroke-width": 1.5 });
    cursor.appendChild(cursorDots[name]);
  });
  svg.appendChild(cursor);
  const tooltip = document.createElement("div");
  tooltip.className = "chart-tooltip";
  tooltip.setAttribute("role", "status");
  tooltip.hidden = true;
  wrapper.appendChild(tooltip);
  // Cover the complete SVG, including the left/right padding and axis labels.
  // A plot-only hit area made the first and last trading-day points difficult
  // to reach with a mouse or touch, even though those points were present in
  // the returned history.
  const hitArea = svgElement("rect", { x: 0, y: 0, width, height, fill: "transparent", "pointer-events": "all", class: "chart-hit-area" });
  svg.appendChild(hitArea);
  const renderTooltip = (event) => {
    const rect = svg.getBoundingClientRect();
    const localX = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const edgeZone = Math.min(Math.max(edgePadding, 48), rect.width / 3);
    const ratio = localX <= edgeZone ? 0 : localX >= rect.width - edgeZone ? 1 : (localX - edgeZone) / Math.max(rect.width - edgeZone * 2, 1);
    const index = Math.max(0, Math.min(points.length - 1, Math.round(ratio * Math.max(points.length - 1, 1))));
    const point = points[index];
    cursor.setAttribute("visibility", "visible");
    cursorLine.setAttribute("x1", x(index));
    cursorLine.setAttribute("x2", x(index));
    series.forEach((name) => {
      const value = point.values[name];
      if (isNumeric(value)) {
        cursorDots[name].setAttribute("cx", x(index));
        cursorDots[name].setAttribute("cy", y(Number(value)));
        cursorDots[name].setAttribute("visibility", "visible");
      } else {
        cursorDots[name].setAttribute("visibility", "hidden");
      }
    });
    tooltip.innerHTML = `<strong>${point.date}</strong>${series.map((name) => `<span><i style="background:${COLORS[name] || "#aab5b0"}"></i>${options.tooltipFormat ? options.tooltipFormat(point.values[name], name) : tooltipValue(point.values[name], name)}${options.rawRatios && point.raw_ratios?.[name] != null ? ` · 价格比值 ${Number(point.raw_ratios[name]).toFixed(4)}` : ""}</span>`).join("")}`;
    tooltip.hidden = false;
    const tooltipWidth = tooltip.offsetWidth;
    const left = Math.min(Math.max((event.clientX - rect.left) + 12, 8), wrapper.clientWidth - tooltipWidth - 8);
    tooltip.style.left = `${left}px`;
    const finitePointValues = series.map((name) => Number(point.values[name])).filter(Number.isFinite);
    const anchorY = finitePointValues.length ? y(Math.max(...finitePointValues)) : pad.top;
    tooltip.style.top = `${Math.max(6, (anchorY / height) * rect.height - tooltip.offsetHeight - 12)}px`;
  };
  const hideTooltip = () => { cursor.setAttribute("visibility", "hidden"); tooltip.hidden = true; };
  // Listen on the complete chart wrapper as well as the SVG hit area. This
  // keeps the first/last-day targets usable when the pointer is over the
  // reserved edge space, an endpoint marker, or a touch device's SVG margin.
  const interactionTarget = wrapper;
  if ("PointerEvent" in window) {
    interactionTarget.onpointermove = renderTooltip;
    interactionTarget.onpointerenter = renderTooltip;
    interactionTarget.onpointerleave = hideTooltip;
    interactionTarget.onpointerdown = renderTooltip;
    interactionTarget.onmousemove = null;
    interactionTarget.onmouseenter = null;
    interactionTarget.onmouseleave = null;
    interactionTarget.onmousedown = null;
  } else {
    interactionTarget.onmousemove = renderTooltip;
    interactionTarget.onmouseenter = renderTooltip;
    interactionTarget.onmouseleave = hideTooltip;
    interactionTarget.onmousedown = renderTooltip;
    interactionTarget.onpointermove = null;
    interactionTarget.onpointerenter = null;
    interactionTarget.onpointerleave = null;
    interactionTarget.onpointerdown = null;
  }
}

function renderPairChart() {
  const isRatio = pairChartMode === "ratio";
  const isWindow = pairChartMode === "window";
  const series = pairChartMode === "absolute" ? ["CGDV", "VTV", "SCHD", "QQQ"] : ["CGDV", "VTV", "SCHD"];
  const points = state.pairs.points.map((point) => ({ date: point.date, values: isRatio ? point.values : isWindow ? point.window_values : point.absolute_values, raw_ratios: point.raw_ratios }));
  drawLineChart($("#pairChart"), points, series, {
    edgePadding: 48,
    rawRatios: isRatio,
    referenceValue: isWindow ? 0 : undefined,
    axisFormat: isWindow ? (value) => `${value.toFixed(0)}%` : undefined,
    tooltipFormat: isWindow ? (value, name) => `${name} / QQQ  ${value == null ? "—" : `${Number(value) >= 0 ? "+" : ""}${Number(value).toFixed(2)}%`}` : undefined,
  });
  $("#pairChartDescription").textContent = isRatio
    ? "每条线表示一组 ETF / QQQ 比值，并把图表首日统一设为 100。上行表示防御 ETF 相对 QQQ 走强，未必是自身上涨。图中的 100 是比较起点；移动鼠标或触摸图表可查看当天数值和价格比值。"
    : isWindow
      ? `比较今日 ETF / QQQ 比值与 ${state.pairs.lookback} 个交易日前的比值。大于 0 表示防御 ETF 相对走强，小于 0 表示相对走弱；还需达到所选投票门槛，才计入成长票或防御票。`
      : "把各资产在图表首日的价格统一设为 100，方便比较各自的涨跌。例如从 100 到 110 表示按这组价格计算上涨 10%。方向投票使用的是配对比值变化，需切换到“周期内变化”查看。";
  $("#pairChart").setAttribute("aria-label", isRatio ? "防御 ETF 除以 QQQ 的相对比值指数" : isWindow ? "防御 ETF 与 QQQ 配对比值在比较周期内的百分比变化" : "防御 ETF 与 QQQ 的价格指数对比");
  $("#pairLegend").innerHTML = series.map((name) => `<span class="legend-item"><span class="legend-line" style="background:${COLORS[name] || "#aab5b0"}"></span>${name}${pairChartMode === "absolute" ? "" : " / QQQ"}</span>`).join("");
  $$('[data-pair-view]').forEach((button) => { const active = button.dataset.pairView === pairChartMode; button.classList.toggle("active", active); button.setAttribute("aria-pressed", String(active)); });
}

function renderTimeline() {
  const rows = state.signals.signals.slice().reverse();
  $("#timeline").innerHTML = rows.length ? rows.map((row) => `<div class="timeline-item ${stateClass(row.state)}">
    <div class="timeline-date">${row.date}</div><div class="timeline-marker"></div>
    <div class="timeline-detail"><strong>${row.state_label}</strong><span>倾向分数 ${row.consensus === null ? "—" : row.consensus.toFixed(2)} · 成长 ${row.risk_on_votes} / 防御 ${row.risk_off_votes} / 中性 ${Math.max(0, 3 - row.risk_on_votes - row.risk_off_votes)} 票</span></div>
  </div>`).join("") : `<div class="timeline-detail"><strong>暂无状态切换</strong><span>需要更多有效价格数据。</span></div>`;
  const events = state.overview.absolute_guard_events || [];
  $("#absoluteEvents").innerHTML = events.length ? events.slice().reverse().map((event) => {
    const isTrigger = event.type === "triggered";
    const exposure = ({ growth: "100%", transition: "50%", defensive: "0%" })[event.relative_state] || "当前相对状态对应的比例";
    const action = isTrigger ? "下一交易日起，模型中的 QQQ 持仓比例设为 0%" : `下一交易日起，允许按相对状态设置 QQQ 持仓比例（${exposure}）`;
    const drawdown = event.drawdown === null || event.drawdown === undefined ? "—" : formatPct(event.drawdown);
    const relative = event.relative_state_label || "数据不足";
    return `<div class="absolute-event ${isTrigger ? "triggered" : "recovered"}"><div class="absolute-event-date">${event.date}</div><div class="absolute-event-body"><strong>${isTrigger ? "绝对防守触发" : "绝对防守解除"} · ${relative}</strong><span>${drawdown}（较近 15 个交易日最高收盘价） · ${action}</span></div></div>`;
  }).join("") : `<div class="timeline-detail"><strong>暂无绝对防守事件</strong><span>绝对防守条件尚未触发，或历史数据尚不足以形成完整事件。</span></div>`;
}

function renderBacktest() {
  const data = state.backtest;
  const periodStart = data.period_start || data.points?.[0]?.date || "—";
  const periodEnd = data.period_end || data.points?.at(-1)?.date || "—";
  const tradingDays = Number(data.trading_days || data.points?.length || 0);
  const filter = data.absolute_filter || "按 QQQ 近期收盘价跌幅检查回撤防守";
  setText("#backtestWindow", `模拟区间：${periodStart} 至 ${periodEnd} · ${tradingDays.toLocaleString()} 个交易日 · 三个 ETF 均有数据的共同历史 · ${filter}`);
  const ratio = (value) => value === null || value === undefined || Number.isNaN(Number(value)) ? "—" : Number(value).toFixed(2);
  const comparisonRows = [
    ["累计收益", formatPct(data.total_return), formatPct(data.signal_only_return), formatPct(data.benchmark_return)],
    ["年化收益", formatPct(data.annualized_return), formatPct(data.signal_only_annualized_return), formatPct(data.benchmark_annualized_return)],
    ["最大回撤", formatPct(data.max_drawdown), formatPct(data.signal_only_max_drawdown), formatPct(data.benchmark_max_drawdown)],
    ["夏普比率", ratio(data.sharpe), ratio(data.signal_only_sharpe), ratio(data.benchmark_sharpe)],
    ["平均 QQQ 持仓比例", formatAllocation(data.strategy_exposure), formatAllocation(data.signal_only_exposure), "100.0%"],
  ];
  $("#backtestSummary").innerHTML = `<div class="backtest-comparison" role="table" aria-label="相对状态加回撤防守、仅按相对状态和持续持有 QQQ 三种模拟对比"><div class="backtest-comparison-grid backtest-comparison-head" role="row"><span role="columnheader">指标</span><span role="columnheader" class="strategy-head">相对状态 + 回撤防守</span><span role="columnheader" class="signal-head">仅按相对状态</span><span role="columnheader" class="benchmark-head">持续持有 QQQ</span></div>${comparisonRows.map(([label, strategy, signalOnly, benchmark]) => `<div class="backtest-comparison-grid backtest-comparison-row" role="row"><span role="rowheader">${label}</span><strong role="cell" class="strategy-value">${strategy}</strong><strong role="cell" class="signal-value">${signalOnly}</strong><strong role="cell" class="benchmark-value">${benchmark}</strong></div>`).join("")}</div>`;
  $("#backtestLegend").innerHTML = [
    ["strategy", "相对状态 + 回撤防守", COLORS.strategy],
    ["signal_only", "仅按相对状态", COLORS.signal_only],
    ["benchmark", "持续持有 QQQ", COLORS.benchmark],
  ].map(([name, label, color]) => `<span class="legend-item"><span class="legend-line" style="background:${color}"></span>${label}</span>`).join("");
  drawLineChart($("#miniChart"), data.points.map((point) => ({ date: point.date, values: { strategy: point.strategy, signal_only: point.signal_only, benchmark: point.benchmark } })), ["strategy", "signal_only", "benchmark"], { height: 320 });
  const detail = `历史最大回撤：带回撤防守的模拟为 ${formatPct(data.max_drawdown)}（${data.drawdown_peak_date || "—"} 至 ${data.drawdown_trough_date || "—"}），持续持有 QQQ 为 ${formatPct(data.benchmark_max_drawdown)}。模拟资金中平均 ${formatAllocation(data.strategy_exposure)} 投入 QQQ；回撤防守共触发或解除 ${data.filter_changes ?? "—"} 次。`;
  setText("#backtestDetail", detail);
}

function bindEvents() {
  $$('[data-research-tab]').forEach((button, index, buttons) => {
    button.addEventListener("click", () => {
      buttons.forEach((tab) => { const selected = tab === button; tab.setAttribute("aria-selected", String(selected)); tab.tabIndex = selected ? 0 : -1; $("#" + tab.getAttribute("aria-controls")).hidden = !selected; });
      trackEvent("research_section_view", { section: button.getAttribute("aria-controls") });
    });
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].click(); buttons[next].focus();
    });
  });
  $("#recalculateButton").addEventListener("click", recalculateVerification);
  $("#sensitivityButton").addEventListener("click", loadSensitivity);
  $("#forwardButton").addEventListener("click", loadForwardObservations);
  $("#researchExport").addEventListener("click", () => trackResearchEvent("research_export"));
  $$('[data-reproduce-feedback]').forEach((button) => button.addEventListener("click", () => {
    trackResearchEvent("research_reproduce_feedback", { outcome: button.dataset.reproduceFeedback });
    setText("#reproduceFeedbackStatus", ui("Thanks for the feedback. Contact hello@tradeview.de5.net if you want to explain a discrepancy.", "感谢反馈。如需说明差异，可联系 hello@tradeview.de5.net。"));
    $$('[data-reproduce-feedback]').forEach((item) => { item.disabled = true; });
  }));
  $$('[data-pair-view]').forEach((button) => button.addEventListener("click", () => { pairChartMode = button.dataset.pairView; trackEvent("metric_switch", { metric: button.dataset.pairView }); if (state.pairs) renderPairChart(); }));
  ["#lookbackSelect", "#thresholdSelect", "#confirmSelect"].forEach((selector) => $(selector).addEventListener("change", (event) => {
    trackEvent("analysis_input", { input_name: event.target.id, input_value: event.target.value });
    loadDashboard({ trigger: "parameter_change" });
  }));
  $("#refreshButton").addEventListener("click", () => { loadDashboard({ trigger: "refresh" }); showToast("正在检查收盘数据，请稍候"); });
  $("#retryDataButton").addEventListener("click", () => { loadDashboard({ trigger: "retry" }); });
  $("#bindEmailButton").addEventListener("click", () => requestEmailVerification("bind"));
  $("#unbindEmailButton").addEventListener("click", () => requestEmailVerification("unbind"));
  $("#verifyEmailButton").addEventListener("click", verifyEmailAddress);
  $("#resendEmailCodeButton").addEventListener("click", resendEmailVerification);
  $("#emailForm").addEventListener("submit", (event) => { event.preventDefault(); requestEmailVerification("bind"); });
  $("#alertEmail").addEventListener("input", () => {
    if (registrationInputTracked) return;
    registrationInputTracked = true;
    trackEvent("registration_input", { field: "email" });
  });
  const helpDialog = $("#helpDialog");
  const closeHelp = () => {
    if (typeof helpDialog.close === "function") helpDialog.close();
    else helpDialog.removeAttribute("open");
  };
  $("#helpButton").addEventListener("click", () => {
    if (typeof helpDialog.showModal === "function") helpDialog.showModal();
    else helpDialog.setAttribute("open", "");
  });
  $("#closeHelpButton").addEventListener("click", closeHelp);
  helpDialog.addEventListener("click", (event) => { if (event.target === helpDialog) closeHelp(); });
  try {
    const savedEmail = window.localStorage.getItem("pair-compass-alert-email") || window.localStorage.getItem("pair-atlas-alert-email");
    if (savedEmail) $("#alertEmail").value = savedEmail;
  } catch (error) { console.debug("Email storage unavailable", error); }
  checkEmailNotificationStatus();
  const notifyButton = $("#notifyButton");
  if (!("Notification" in window)) {
    notifyButton.hidden = true;
  } else if (Notification.permission === "granted") {
    notifyButton.textContent = "提醒已开启";
    notifyButton.disabled = true;
  } else if (Notification.permission === "denied") {
    notifyButton.textContent = "提醒已禁用";
    notifyButton.disabled = true;
  } else {
    notifyButton.addEventListener("click", async () => {
      try {
        const permission = await Notification.requestPermission();
        if (permission === "granted") {
          notifyButton.textContent = "提醒已开启";
          notifyButton.disabled = true;
          showToast("新信号提醒已开启");
        } else {
          notifyButton.textContent = "提醒未开启";
        }
      } catch (error) {
        notifyButton.textContent = "提醒不可用";
        console.debug("Browser notification permission unavailable", error);
      }
    });
  }
  window.addEventListener("resize", () => { if (state.pairs) renderPairChart(); if (state.backtest) renderBacktest(); });
  // The Worker serves the cached daily snapshot during the session. Its
  // server-side snapshot function contacts providers only after the first
  // completed regular session of the day, so this check does not create
  // repeated intraday provider requests.
  window.setInterval(() => {
    if (!document.hidden) {
      loadDashboard({ silent: true, trigger: "auto_refresh" });
      checkEmailNotificationStatus();
    }
  }, AUTO_REFRESH_MS);
}

bindEvents();
loadDashboard({ trigger: "initial" });
