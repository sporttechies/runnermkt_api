// Shared test setup. Needs a throwaway database: set TEST_DATABASE_URL (it is wiped on every run!).
const http = require("http");

if (!process.env.TEST_DATABASE_URL) {
  console.error("Set TEST_DATABASE_URL to a disposable database. It is emptied on every test run.");
  process.exit(1);
}
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.JWT_SECRET = "test-secret-123";
process.env.NODE_ENV = "test";
process.env.RESEND_API_KEY = "test-key";
process.env.MAIL_GAP_MS = "5";
process.env.STORE_URL = "http://store.test";
process.env.VENDOR_URL = "http://vendor.test";
process.env.ADMIN_URL = "http://admin.test";
process.env.DATABASE_SSL = "false";

const outbox = [];
const mailServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    outbox.push(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: "mail_" + outbox.length }));
  });
});

async function start() {
  await new Promise((r) => mailServer.listen(0, r));
  process.env.RESEND_API_URL = `http://127.0.0.1:${mailServer.address().port}/emails`;
  const { pool } = require("../src/config/db");
  // Start from nothing so every run is the same.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const { migrate } = require("../scripts/migrate");
  await migrate({ log: () => {} });
  const app = require("../src/app");
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})), headers: r.headers };
  };
  const stop = async () => { server.close(); mailServer.close(); await pool.end(); };
  return { api, pool, stop, outbox, base };
}

/** Waits (the mail queue is asynchronous) until `check()` is true or time runs out. */
async function waitFor(check, ms = 10000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
/** Pulls the ?token= value out of the newest email to `to`. */
const tokenFrom = (outbox, to) => {
  const mail = [...outbox].reverse().find((m) => m.to.includes(to));
  const m = mail && /token=([A-Za-z0-9_-]+)/.exec(mail.text);
  return m ? decodeURIComponent(m[1]) : null;
};

/** Confirm as the seller, then let RunnerMKT receive, pack, dispatch and deliver. Returns every status code. */
async function advance(t, sellerToken, adminToken, soId, actions = ["confirm", "receive", "pack", "dispatch", "deliver"]) {
  const orderId = (await t.pool.query(`SELECT order_id FROM seller_orders WHERE id = $1`, [soId])).rows[0].order_id;
  const out = [];
  for (const a of actions) {
    const r = a === "confirm" ? await t.api("POST", `/api/vendor/orders/${soId}/transition`, { action: a }, sellerToken) : await t.api("POST", `/api/admin/orders/${orderId}/seller-orders/${soId}/step`, { action: a }, adminToken);
    out.push(r.status);
  }
  return out;
}
/** The free pickup station (fee 0), so test totals stay equal to the item prices. */
const pickupPoint = async (t) => (await t.pool.query(`SELECT id FROM delivery_points WHERE type = 'pickup'`)).rows[0].id;
const campPoint = async (t) => (await t.pool.query(`SELECT id FROM delivery_points WHERE name = 'Kerio View'`)).rows[0].id;

module.exports = { advance, pickupPoint, campPoint, start, waitFor, tokenFrom };
