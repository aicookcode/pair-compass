// Serve the actual UI with a real D1 snapshot and controlled response timing.
// node tests/serve_layout_qa.mjs .wrangler/layout-snapshot.json
// /slow = delayed success; /failure = delayed failure; /recover = fail once.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { derivedResults, sensitivityPayload } from "../worker.js";

const raw = JSON.parse((await readFile(process.argv[2], "utf8")).replace(/^\uFEFF/, ""));
const stored = raw[0].results[0];
const payload = JSON.parse(stored.payload);
const data = { ...payload, prices: Object.fromEntries(Object.entries(payload.prices).map(([ticker, rows]) => [ticker, new Map(rows)])), cachedAt: Date.parse(stored.fetched_at) };
const root = resolve("static");
const attempts = new Map();
const contentTypes = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1:8789");
    response.setHeader("Cache-Control", "no-store");
    if (["/slow", "/failure", "/recover"].includes(url.pathname)) {
      const token = `${url.pathname.slice(1)}-${Date.now()}`;
      response.setHeader("Set-Cookie", `qa=${token}; Path=/; SameSite=Lax`);
      response.setHeader("Content-Type", contentTypes[".html"]);
      return response.end(await readFile(resolve(root, "index.html")));
    }
    if (url.pathname.startsWith("/api/")) {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      if (url.pathname === "/api/notifications/status") return response.end(JSON.stringify({ configured: true }));
      if (url.pathname === "/api/research/sensitivity") {
        const p = { lookback: Number(url.searchParams.get("lookback") || 30), threshold: Number(url.searchParams.get("threshold") || 0.015), confirmDays: Number(url.searchParams.get("confirm_days") || 2) };
        return response.end(JSON.stringify(sensitivityPayload(data, p)));
      }
      if (url.pathname === "/api/dashboard") {
        const token = request.headers.cookie?.match(/qa=([^;]+)/)?.[1] || "default";
        const attempt = attempts.get(token) || 0;
        attempts.set(token, attempt + 1);
        await new Promise((done) => setTimeout(done, 1800));
        if (token.startsWith("failure") || (token.startsWith("recover") && attempt === 0)) {
          response.statusCode = 503;
          return response.end(JSON.stringify({ error: "QA: upstream unavailable" }));
        }
        const p = { lookback: Number(url.searchParams.get("lookback") || 30), threshold: Number(url.searchParams.get("threshold") || 0.015), confirmDays: Number(url.searchParams.get("confirm_days") || 2) };
        const derived = derivedResults(data, p);
        return response.end(JSON.stringify({ ...derived, pairs: { ...derived.pairs, lookback: p.lookback }, health: { available: true, source: data.source, rows: data.prices.QQQ.size, last_updated: derived.overview.date } }));
      }
      response.statusCode = 404;
      return response.end(JSON.stringify({ error: "No QA route" }));
    }
    const filename = resolve(root, url.pathname === "/" ? "index.html" : `.${url.pathname}`);
    if (!filename.startsWith(root + sep)) { response.statusCode = 403; return response.end(); }
    response.setHeader("Content-Type", contentTypes[extname(filename)] || "application/octet-stream");
    response.end(await readFile(filename));
  } catch (error) { response.statusCode = 500; response.end(String(error.message)); }
}).listen(8789, "127.0.0.1", () => console.log(`Real-snapshot QA server: http://127.0.0.1:8789/slow (data: ${stored.session_day})`));
