import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";

const sqlite = new DatabaseSync(":memory:");
for (const name of ["0001_notifications.sql", "0004_email_verification.sql", "0005_notification_capacity_alerts.sql", "0006_email_verification_rate_limits.sql"]) {
  sqlite.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
}
const db = {
  prepare(sql) {
    const statement = (args) => ({
      bind(...values) { return statement(values); },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async run() { return { meta: { changes: sqlite.prepare(sql).run(...args).changes } }; },
    });
    return statement([]);
  },
};
const env = {
  DB: db,
  BREVO_API_KEY: "test-key",
  BREVO_FROM_EMAIL: "Pair Compass <alerts@mail.tradeview.de5.net>",
  EMAIL_BINDING_CAPACITY: "500",
  EMAIL_VERIFICATION_BIND_24H_LIMIT: "40",
  EMAIL_VERIFICATION_TOTAL_24H_LIMIT: "60",
};
const sent = [];
let failNextSend = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(url, "https://api.brevo.com/v3/smtp/email");
  sent.push(JSON.parse(options.body));
  if (failNextSend) {
    failNextSend = false;
    return new Response("unavailable", { status: 503 });
  }
  return new Response("{}", { status: 201 });
};
const seed = sqlite.prepare("INSERT INTO email_verifications (id, email, purpose, code_hash, expires_at, created_at, request_ip) VALUES (?, ?, 'bind', 'test', ?, ?, ?)");
const older = new Date(Date.now() - 2 * 60 * 1000).toISOString();
const expiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
const clear = () => sqlite.exec("DELETE FROM email_verifications");

async function requestCode(purpose, email, ip) {
  const response = await worker.fetch(new Request(`https://tradeview.de5.net/api/notifications/${purpose}/request`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ email }),
  }), env);
  return { status: response.status, body: await response.json() };
}

try {
  const concurrent = await Promise.all([
    requestCode("bind", "race@example.com", "192.0.2.1"),
    requestCode("bind", "race@example.com", "192.0.2.2"),
  ]);
  assert.deepEqual(concurrent.map((result) => result.status).sort(), [200, 429]);
  assert.equal(sent.length, 1, "concurrent requests reserve only one send");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM email_verifications").get().n, 1);

  clear();
  for (let i = 0; i < 4; i++) seed.run(`email-${i}`, "limited@example.com", expiry, older, `198.51.100.${i + 1}`);
  const emailLimited = await requestCode("bind", "limited@example.com", "192.0.2.3");
  assert.equal(emailLimited.status, 429, "a single mailbox gets at most four codes in a rolling day");

  clear();
  for (let i = 0; i < 20; i++) seed.run(`ip-${i}`, `ip${i}@example.com`, expiry, older, "192.0.2.4");
  const ipLimited = await requestCode("bind", "fresh@example.com", "192.0.2.4");
  assert.equal(ipLimited.status, 429, "a single network gets at most twenty codes in a rolling day");

  clear();
  env.EMAIL_VERIFICATION_BIND_24H_LIMIT = "2";
  env.EMAIL_VERIFICATION_TOTAL_24H_LIMIT = "3";
  assert.equal((await requestCode("bind", "first@example.com", "192.0.2.5")).status, 200);
  assert.equal((await requestCode("bind", "second@example.com", "192.0.2.6")).status, 200);
  assert.equal((await requestCode("bind", "third@example.com", "192.0.2.7")).status, 429);
  sqlite.prepare("INSERT INTO subscribers (email, active, created_at) VALUES (?, 1, ?)").run("bound@example.com", new Date().toISOString());
  sqlite.prepare("INSERT INTO subscribers (email, active, created_at) VALUES (?, 1, ?)").run("bound2@example.com", new Date().toISOString());
  assert.equal((await requestCode("unbind", "bound@example.com", "192.0.2.8")).status, 200, "unbind retains a reserved global slot");
  const totalLimited = await requestCode("unbind", "bound2@example.com", "192.0.2.9");
  assert.equal(totalLimited.status, 429, "total cap still protects the provider");
  assert.match(totalLimited.body.error, /联系 hello@tradeview\.de5\.net/);

  clear();
  env.EMAIL_VERIFICATION_BIND_24H_LIMIT = "40";
  env.EMAIL_VERIFICATION_TOTAL_24H_LIMIT = "60";
  failNextSend = true;
  const originalError = console.error;
  const expectedErrors = [];
  console.error = (...args) => expectedErrors.push(args);
  try {
    assert.equal((await requestCode("bind", "failure@example.com", "192.0.2.10")).status, 503);
  } finally {
    console.error = originalError;
  }
  assert(expectedErrors.length > 0, "provider failure is logged for diagnosis");
  const failed = sqlite.prepare("SELECT consumed_at FROM email_verifications WHERE email = ?").get("failure@example.com");
  assert(failed.consumed_at, "a failed delivery cannot leave a usable code");
  assert.equal((await requestCode("bind", "failure@example.com", "192.0.2.11")).status, 429, "failed attempts also count toward the cooldown");

  clear();
  const requested = await requestCode("bind", "guesses@example.com", "192.0.2.12");
  assert.equal(requested.status, 200);
  const deliveredCode = sent.at(-1).textContent.match(/验证码：(\d{6})/)?.[1];
  const wrongCode = deliveredCode === "000000" ? "999999" : "000000";
  for (let i = 0; i < 5; i++) {
    const response = await worker.fetch(new Request("https://tradeview.de5.net/api/notifications/bind/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "guesses@example.com", verification_id: requested.body.verification_id, code: wrongCode }),
    }), env);
    assert.equal(response.status, 400);
  }
  const afterGuesses = await worker.fetch(new Request("https://tradeview.de5.net/api/notifications/bind/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "guesses@example.com", verification_id: requested.body.verification_id, code: deliveredCode }),
  }), env);
  assert.equal((await afterGuesses.json()).code, "verification_attempts_exceeded");
  console.log("PASS: atomic send reservation, email/IP/global limits, unbind reserve, failed-send cooldown, and five-attempt code lockout.");
} finally {
  globalThis.fetch = originalFetch;
  sqlite.close();
}
