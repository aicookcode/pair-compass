import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../worker.js";

const site = "https://tradeview.de5.net";
const pagePaths = ["/", "/pair-trading", "/research-cases", "/about", "/methodology", "/data-sources", "/risk-disclosure", "/privacy", "/terms", "/contact"];
let assetsRequested = 0;
const env = {
  ASSETS: {
    async fetch(request) {
      assetsRequested++;
      const pathname = new URL(request.url).pathname;
      if (!pagePaths.includes(pathname)) return new Response("Not found", { status: 404 });
      const filename = pathname === "/" ? "index.html" : `${pathname.slice(1)}.html`;
      const html = await readFile(new URL(`../static/${filename}`, import.meta.url), "utf8");
      return new Response(request.method === "HEAD" ? null : html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  },
};

const seenTitles = new Set();
for (const pathname of pagePaths) {
  const response = await worker.fetch(new Request(`${site}${pathname}`), env);
  assert.equal(response.status, 200, `${pathname}: fetchable public page`);
  assert(response.headers.get("strict-transport-security")?.includes("max-age=31536000"), `${pathname}: HSTS enabled on HTTPS`);
  const html = await response.text();
  const title = html.match(/<title>([^<]+)<\/title>/)?.[1]?.trim();
  assert(title, `${pathname}: has non-empty title`);
  assert(!seenTitles.has(title), `${pathname}: unique title (duplicate: ${title})`);
  seenTitles.add(title);
  assert.equal((html.match(/<h1\b/g) || []).length, 1, `${pathname}: one primary heading`);
  assert(html.includes(`<link rel="canonical" href="${site}${pathname}"`), `${pathname}: self canonical`);
  assert(html.includes('name="robots" content="index,follow,max-image-preview:large"'), `${pathname}: indexable`);
  assert(!/noindex/i.test(html), `${pathname}: no conflicting noindex`);
  assert.equal((html.match(/googletagmanager\.com\/gtag\/js\?id=G-5BB4S1LBWK/g) || []).length, 1, `${pathname}: analytics injected once`);
  if (pathname === "/") {
    const homeSchemaText = html.match(/<script id="home-page-schema" type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    assert(homeSchemaText, "Homepage has structured JSON-LD metadata");
    const homeSchema = JSON.parse(homeSchemaText);
    assert(homeSchema["@graph"].some((node) => node["@type"] === "WebApplication"), "Homepage declares WebApplication schema");
    assert(homeSchema["@graph"].some((node) => node["@type"] === "FAQPage"), "Homepage declares FAQPage schema");
  } else {
    const schemaText = html.match(/<script id="public-page-schema" type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    assert(schemaText, `${pathname}: structured page metadata`);
    const schema = JSON.parse(schemaText);
    assert.equal(schema["@graph"][0].url, `${site}${pathname}`);
    assert.equal(schema["@graph"][1].itemListElement[1].item, `${site}${pathname}`);
  }
  const headResponse = await worker.fetch(new Request(`${site}${pathname}`, { method: "HEAD" }), env);
  assert.equal(headResponse.status, 200, `${pathname}: HEAD fetchable`);
  assert.equal(await headResponse.text(), "", `${pathname}: HEAD has no content body`);
}

for (const pathname of pagePaths) {
  const aliases = pathname === "/" ? ["/index", "/index.html"] : [`${pathname}/`, `${pathname}.html`];
  for (const alias of aliases) {
    for (const scheme of ["http", "https"]) {
      for (const method of ["GET", "HEAD"]) {
        const before = assetsRequested;
        const response = await worker.fetch(new Request(`${scheme}://tradeview.de5.net${alias}?ref=guide`, { method }), env);
        assert.equal(response.status, 301, `${method} ${scheme} ${alias}: permanent 301 redirect`);
        assert.equal(response.headers.get("location"), `${site}${pathname}?ref=guide`, `${alias}: one hop and query retained`);
        assert.equal(assetsRequested, before, `${alias}: redirect does not recurse through assets`);
      }
    }
  }
  const response = await worker.fetch(new Request(`http://tradeview.de5.net${pathname}`), env);
  assert.equal(response.status, 301, `${pathname}: HTTP redirects with 301 to HTTPS`);
  assert.equal(response.headers.get("location"), `${site}${pathname}`);
}
const forwardedHttp = await worker.fetch(new Request(`${site}/`, { headers: { "x-forwarded-proto": "http" } }), env);
assert.equal(forwardedHttp.status, 301, "x-forwarded-proto http redirects with 301 to HTTPS");
assert.equal(forwardedHttp.headers.get("location"), `${site}/`);
const cfVisitorHttp = await worker.fetch(new Request(`${site}/methodology`, { headers: { "cf-visitor": '{"scheme":"http"}' } }), env);
assert.equal(cfVisitorHttp.status, 301, "cf-visitor http redirects with 301 to HTTPS");
assert.equal(cfVisitorHttp.headers.get("location"), `${site}/methodology`);
const localHttp = await worker.fetch(new Request("http://127.0.0.1:8787/"), env);
assert.equal(localHttp.status, 200, "Local dev HTTP stays reachable without redirect");
assert.equal((await worker.fetch(new Request(`${site}/missing-public-page`), env)).status, 404, "Unknown URLs stay 404");
assert.equal((await worker.fetch(new Request(`${site}/api/missing.html`), env)).status, 404, "API paths are not normalized as content pages");
const notificationStatus = await worker.fetch(new Request(`${site}/api/notifications/status`), env);
assert.equal(notificationStatus.status, 200, "Existing notification status API remains reachable");
assert(notificationStatus.headers.get("content-type").includes("application/json"));

const homepage = await readFile(new URL("../static/index.html", import.meta.url), "utf8");
const guideSection = homepage.match(/<section class="research-guides"[\s\S]*?<\/section>/)?.[0];
assert(guideSection, "Visible research entry points are in the initial HTML");
for (const pathname of ["/methodology", "/data-sources", "/risk-disclosure"]) {
  assert(guideSection.includes(`href="${pathname}"`), `Homepage guide links to ${pathname}`);
}
for (const pathname of ["/pair-trading", "/research-cases"]) {
  assert(guideSection.includes(`href="${pathname}"`), `Homepage guide links to ${pathname}`);
}
const methodPage = await readFile(new URL("../static/methodology.html", import.meta.url), "utf8");
const sourcePage = await readFile(new URL("../static/data-sources.html", import.meta.url), "utf8");
assert(methodPage.includes('id="review-steps"') && methodPage.includes('href="/data-sources"'));
assert(sourcePage.includes('id="using-data"') && sourcePage.includes('href="/methodology"'));

const sitemap = await readFile(new URL("../static/sitemap.xml", import.meta.url), "utf8");
const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
assert.deepEqual(sitemapUrls, pagePaths.map((pathname) => `${site}${pathname}`));
assert(!sitemap.includes("optionscan"), "OptionScan is not submitted for indexing");
assert.equal((sitemap.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g) || []).length, pagePaths.length);
const robots = await readFile(new URL("../static/robots.txt", import.meta.url), "utf8");
assert(!robots.includes("`r`n"), "robots.txt has valid newlines without escaped PowerShell tokens");
assert(robots.includes(`Sitemap: ${site}/sitemap.xml`) && robots.includes("Allow: /") && robots.includes("Disallow: /api/") && robots.includes("Disallow: /zh/"));
assert(homepage.includes("pair trading") && homepage.includes("relative strength") && homepage.includes("market comparison"), "Homepage exposes English product-intent terms");
for (const ticker of ["QQQ", "SCHD", "VTV", "CGDV"]) assert(homepage.includes(ticker), `Homepage exposes target ETF ticker ${ticker}`);
const pairTradingPage = await readFile(new URL("../static/pair-trading.html", import.meta.url), "utf8");
const casesPage = await readFile(new URL("../static/research-cases.html", import.meta.url), "utf8");
const appJs = await readFile(new URL("../static/app.js", import.meta.url), "utf8");
assert(pairTradingPage.includes("pair trading") && pairTradingPage.includes("relative strength") && pairTradingPage.includes("market comparison"), "SEO landing page covers product-intent terms");
assert(casesPage.includes("Research Cases") && casesPage.includes("href=\"/#researchLab\""), "Research cases page links to live verification");
for (const eventName of ["analysis_submit", "view_results", "analysis_input", "metric_switch", "registration_input", "registration_complete", "research_export"]) assert(appJs.includes(`"${eventName}"`), `GA4 event ${eventName} is wired in the dashboard`);
assert.equal((await worker.fetch(new Request(`${site}/api/notifications/status`), env)).headers.get("x-robots-tag"), "noindex, nofollow", "API responses are excluded from indexing");
console.log("PASS: 10 indexable public pages, canonical redirects, bilingual SEO entry points, research links, sitemap, HEAD/404 and API noindex routing.");
