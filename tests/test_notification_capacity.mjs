import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";

const sqlite = new DatabaseSync(":memory:");
for (const filename of ["0001_notifications.sql", "0004_email_verification.sql", "0005_notification_capacity_alerts.sql", "0006_email_verification_rate_limits.sql"]) {
  sqlite.exec(await readFile(new URL(`../migrations/${filename}`, import.meta.url), "utf8"));
}
const db = {
  prepare(sql) {
    const statement = (args) => ({
      bind(...values) { return statement(values); },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async run() { return { meta: { changes: sqlite.prepare(sql).run(...args).changes } }; },
    });
    return statement([]);
  },
};
const sent = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(url, "https://api.brevo.com/v3/smtp/email");
  sent.push(JSON.parse(options.body));
  return new Response("{}", { status: 201 });
};
const env = {
  DB: db,
  BREVO_API_KEY: "test-key",
  BREVO_FROM_EMAIL: "Pair Compass <alerts@mail.tradeview.de5.net>",
  CAPACITY_ALERT_EMAIL: "hello@tradeview.de5.net",
  EMAIL_BINDING_CAPACITY: "500",
};
const site = "https://tradeview.de5.net";
const active = () => Number(sqlite.prepare("SELECT COUNT(*) AS total FROM subscribers WHERE active = 1").get().total);
const seed = sqlite.prepare("INSERT INTO subscribers (email, active, created_at) VALUES (?, 1, ?)");
for (let i = 0; i < 449; i++) seed.run(`seed${i}@example.com`, new Date().toISOString());

async function post(path, payload, ip) {
  const response = await worker.fetch(new Request(`${site}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(payload),
  }), env);
  return { status: response.status, body: await response.json() };
}

async function requestCode(email, ip) {
  const response = await post("/api/notifications/bind/request", { email }, ip);
  assert.equal(response.status, 200);
  const code = sent.at(-1).textContent.match(/验证码：(\d{6})/)?.[1];
  assert.match(code, /^\d{6}$/);
  return { ...response.body, code };
}

async function verify(email, request, ip) {
  return post("/api/notifications/bind/verify", { email, verification_id: request.verification_id, code: request.code }, ip);
}

try {
  const status = async () => (await (await worker.fetch(new Request(`${site}/api/notifications/status`), env)).json()).capacity;
  assert.deepEqual(await status(), { active: 449, limit: 500, full: false, warning: false });

  const code450 = await requestCode("user450@example.com", "192.0.2.1");
  assert.equal((await verify("user450@example.com", code450, "192.0.2.1")).status, 200);
  assert.equal(active(), 450);
  assert.equal(sent.filter((mail) => mail.to[0].email === env.CAPACITY_ALERT_EMAIL).length, 0);

  const code451 = await requestCode("user451@example.com", "192.0.2.2");
  assert.equal((await verify("user451@example.com", code451, "192.0.2.2")).status, 200);
  assert.equal(active(), 451);
  assert.equal(sent.filter((mail) => mail.to[0].email === env.CAPACITY_ALERT_EMAIL).length, 1);

  const code452 = await requestCode("user452@example.com", "192.0.2.3");
  assert.equal((await verify("user452@example.com", code452, "192.0.2.3")).status, 200);
  assert.equal(sent.filter((mail) => mail.to[0].email === env.CAPACITY_ALERT_EMAIL).length, 1, "warn only once per capacity level");

  for (let i = 452; i < 499; i++) seed.run(`extra${i}@example.com`, new Date().toISOString());
  assert.equal(active(), 499);
  const pending = await requestCode("pending@example.com", "192.0.2.4");
  seed.run("last@example.com", new Date().toISOString());
  assert.deepEqual(await status(), { active: 500, limit: 500, full: true, warning: true });
  const blocked = await post("/api/notifications/bind/request", { email: "blocked@example.com" }, "192.0.2.5");
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "binding_capacity_full");
  const blockedVerification = await verify("pending@example.com", pending, "192.0.2.4");
  assert.equal(blockedVerification.status, 409, "a pending code cannot bypass a newly filled capacity");
  assert.equal(active(), 500);

  sqlite.prepare("UPDATE subscribers SET active = 0 WHERE email = ?").run("last@example.com");
  assert.equal((await verify("pending@example.com", pending, "192.0.2.4")).status, 200, "pending code remains usable after a slot opens");
  assert.equal(active(), 500);

  const unbindRequest = await post("/api/notifications/unbind/request", { email: "seed0@example.com" }, "192.0.2.7");
  assert.equal(unbindRequest.status, 200, "unbinding remains available at capacity");
  const unbindCode = sent.at(-1).textContent.match(/验证码：(\d{6})/)?.[1];
  const unbound = await post("/api/notifications/unbind/verify", { email: "seed0@example.com", verification_id: unbindRequest.body.verification_id, code: unbindCode }, "192.0.2.7");
  assert.equal(unbound.status, 200);
  assert.equal(active(), 499);
  seed.run("replacement@example.com", new Date().toISOString());
  assert.equal(active(), 500);

  env.EMAIL_BINDING_CAPACITY = "550";
  assert.equal((await status()).full, false, "raising capacity reopens binding without a code change");
  const reopened = await requestCode("new@example.com", "192.0.2.6");
  assert.equal(reopened.ok, true);
  assert.equal((await verify("new@example.com", reopened, "192.0.2.6")).status, 200);
  assert.equal(sent.filter((mail) => mail.to[0].email === env.CAPACITY_ALERT_EMAIL).length, 2, "new capacity level gets one fresh warning if still above 90%");
  console.log("PASS: email capacity, >90% single alert, full-capacity rejection, pending-code protection, and reopen after limit increase.");
} finally {
  globalThis.fetch = originalFetch;
  sqlite.close();
}
