const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
// Read when the app loads, so set before it starts.
process.env.CORS_ORIGIN = "http://store.test,http://admin.test";
process.env.API_RATE_MAX = "400";
const { start } = require("./helpers");
const { check } = require("../src/config/env");
const PASS = "correct-horse-1";
let t, tokens = {};

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const v = await createAccount({ email: "sam@x.test", name: "Sam", password: PASS, type: "vendor", verified: true });
  await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'sam','Sam Sports','Sam','sam@x.test','approved',1000)`, [v.id]);
  const c = await createAccount({ email: "cora@x.test", name: "Cora", password: PASS, type: "customer", verified: true });
  await t.pool.query(`INSERT INTO customers (account_id, phone) VALUES ($1,'0711000000')`, [c.id]);
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  tokens = { admin: await login("boss@x.test", "staff"), vendor: await login("sam@x.test", "vendor"), customer: await login("cora@x.test", "customer") };
});
test.after(() => t.stop());

test("startup refuses unsafe production settings and warns about risky ones", () => {
  const good = { NODE_ENV: "production", DATABASE_URL: "postgres://x", JWT_SECRET: "a".repeat(48), STORE_URL: "https://s.example", VENDOR_URL: "https://v.example", ADMIN_URL: "https://a.example", CORS_ORIGIN: "https://s.example,https://v.example,https://a.example", RESEND_API_KEY: "k" };
  assert.deepEqual(check(good), { errors: [], warnings: [] });
  const bad = (over) => check({ ...good, ...over }).errors.join(" | ");
  assert.match(bad({ JWT_SECRET: "short" }), /JWT_SECRET is too weak/);
  assert.match(bad({ JWT_SECRET: "change-me-" + "x".repeat(40) }), /too weak/);
  assert.match(bad({ JWT_SECRET: "" }), /JWT_SECRET is missing/);
  assert.match(bad({ DATABASE_URL: "" }), /DATABASE_URL is missing/);
  assert.match(bad({ CORS_ORIGIN: "*" }), /must not be \*/);
  assert.match(bad({ CORS_ORIGIN: "" }), /CORS_ORIGIN must list/);
  assert.match(bad({ CORS_ORIGIN: "store.example" }), /not a valid web address/);
  assert.match(bad({ STORE_URL: "" }), /STORE_URL is required/);
  assert.match(bad({ MPESA_CONSUMER_KEY: "k", MPESA_CALLBACK_SECRET: "short", MPESA_CALLBACK_BASE_URL: "https://api.example" }), /MPESA_CALLBACK_SECRET/);
  assert.match(bad({ MPESA_CONSUMER_KEY: "k", MPESA_CALLBACK_SECRET: "s".repeat(30), MPESA_CALLBACK_BASE_URL: "http://api.example" }), /MPESA_CALLBACK_BASE_URL/);
  const warn = check({ ...good, STORE_URL: "http://s.example", RESEND_API_KEY: "", PAYSTACK_SECRET_KEY: "sk_test_abc", DATABASE_SSL: "false" }).warnings.join(" | ");
  assert.match(warn, /STORE_URL should start with https/); assert.match(warn, /RESEND_API_KEY/); assert.match(warn, /test key/); assert.match(warn, /DATABASE_SSL/);
  // development stays easy
  assert.deepEqual(check({ DATABASE_URL: "x", JWT_SECRET: "dev" }).errors, []);
});

test("responses carry a request id and security headers, and never reveal the framework", async () => {
  const r = await t.api("GET", "/api/health");
  assert.match(r.headers.get("x-request-id"), /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(r.headers.get("x-powered-by"), null);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.ok(r.headers.get("strict-transport-security"));
  const echoed = await fetch(t.base + "/api/health", { headers: { "X-Request-Id": "trace-12345678" } });
  assert.equal(echoed.headers.get("x-request-id"), "trace-12345678");
  const evil = await fetch(t.base + "/api/health", { headers: { "X-Request-Id": "bad id\twith spaces" } }).catch(() => null);
  if (evil) assert.notEqual(evil.headers.get("x-request-id"), "bad id\twith spaces");
});

test("private routes are never cached; the readiness check answers", async () => {
  for (const [m, p, tok] of [["GET", "/api/customer/orders", tokens.customer], ["GET", "/api/admin/orders", tokens.admin], ["GET", "/api/vendor/orders", tokens.vendor], ["GET", "/api/customer/orders", undefined], ["POST", "/api/auth/login", undefined]]) {
    const r = await t.api(m, p, m === "POST" ? {} : undefined, tok);
    assert.equal(r.headers.get("cache-control"), "no-store", `${m} ${p}`);
  }
  assert.equal((await t.api("POST", "/api/public/track", { number: "RM-1", email: "a@b.co" })).headers.get("cache-control"), "no-store");
  const ready = await t.api("GET", "/api/health/ready");
  assert.equal(ready.status, 200); assert.deepEqual(ready.body, { status: "ready" });
});

test("bad requests get clean answers, never a stack trace", async () => {
  const raw = (body, ct = "application/json") => fetch(t.base + "/api/auth/login", { method: "POST", headers: { "Content-Type": ct }, body });
  const broken = await raw("{not json");
  assert.equal(broken.status, 400); assert.deepEqual(await broken.json(), { message: "That request couldn't be read" });
  const huge = await raw(JSON.stringify({ email: "a@b.co", password: "x".repeat(4 * 1024 * 1024) }));
  assert.equal(huge.status, 413);
  const none = await t.api("GET", "/api/nope"); assert.equal(none.status, 404); assert.deepEqual(none.body, { message: "Not found" });
  const wrongType = await raw("email=a", "text/plain");
  assert.ok([400, 415].includes(wrongType.status));
  const inj = await t.api("POST", "/api/public/track", { number: "RM-1' OR '1'='1", email: "x@y.co" });
  assert.equal(inj.status, 404); // parameters are bound, never pasted into SQL
  assert.equal((await t.api("GET", "/api/public/products?q=%27%3B%20DROP%20TABLE%20orders%3B--")).status, 200);
  assert.equal((await t.api("GET", "/api/public/products?page=-5&limit=99999&sort=zzz")).status, 200);
  assert.ok((await t.api("GET", "/api/admin/orders/not-a-uuid", null, tokens.admin)).status === 404);
});

test("only the listed app addresses may call the API from a browser", async () => {
  const ask = (origin) => fetch(t.base + "/api/public/products", { headers: { Origin: origin } });
  assert.equal((await ask("http://store.test")).headers.get("access-control-allow-origin"), "http://store.test");
  assert.equal((await ask("http://evil.test")).headers.get("access-control-allow-origin"), null);
  const pre = await fetch(t.base + "/api/customer/orders", { method: "OPTIONS", headers: { Origin: "http://evil.test", "Access-Control-Request-Method": "POST" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), null);
});

test("access control sweep: every private route refuses anonymous callers and the wrong kind of account", async () => {
  const routes = [];
  for (const [file, prefix, skip] of [["modules/admin/admin.routes.js", "/api/admin", []], ["modules/seller/seller.routes.js", "/api/vendor", ["/register"]], ["modules/customer/customer.routes.js", "/api/customer", ["/register"]]]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");
    for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\("([^"]+)"/g)) if (!skip.includes(m[2])) routes.push({ method: m[1].toUpperCase(), url: prefix + m[2].replace(/:\w+/g, "11111111-1111-4111-8111-111111111111"), prefix });
  }
  assert.ok(routes.length > 90, `found ${routes.length} routes`);
  const wrong = { "/api/admin": ["customer", "vendor"], "/api/vendor": ["customer", "admin"], "/api/customer": ["vendor", "admin"] };
  for (const r of routes) {
    assert.equal((await t.api(r.method, r.url, r.method === "GET" ? undefined : {})).status, 401, `anonymous ${r.method} ${r.url}`);
    for (const who of wrong[r.prefix]) {
      const s = (await t.api(r.method, r.url, r.method === "GET" ? undefined : {}, tokens[who])).status;
      assert.equal(s, 403, `${who} on ${r.method} ${r.url} got ${s}`);
    }
  }
  // a tampered or expired token is just "not signed in"
  const parts = tokens.admin.split(".");
  assert.equal((await t.api("GET", "/api/admin/orders", null, parts[0] + "." + parts[1] + ".AAAA")).status, 401);
  const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url") + "." + parts[1] + ".";
  assert.equal((await t.api("GET", "/api/admin/orders", null, none)).status, 401); // the "alg: none" trick
});

test("login does not reveal which emails have accounts, and slows down guessing", async () => {
  const rateLimit = require("../src/shared/middleware/rate-limit").rateLimit; rateLimit.resetAll();
  const a = await t.api("POST", "/api/auth/login", { email: "nobody@x.test", password: "whatever-123", audience: "customer" });
  const b = await t.api("POST", "/api/auth/login", { email: "cora@x.test", password: "wrong-password-1", audience: "customer" });
  assert.equal(a.status, 401); assert.equal(b.status, 401); assert.deepEqual(a.body, b.body);
  let last; for (let i = 0; i < 12; i++) last = await t.api("POST", "/api/auth/login", { email: "cora@x.test", password: "wrong-" + i, audience: "customer" });
  assert.equal(last.status, 429); assert.ok(last.headers.get("retry-after"));
  rateLimit.resetAll();
});

test("one address cannot flood the API, but payment callbacks are never throttled", async () => {
  const rateLimit = require("../src/shared/middleware/rate-limit").rateLimit; rateLimit.resetAll();
  let blocked = 0;
  for (let i = 0; i < 450; i++) if ((await t.api("GET", "/api/health")).status === 429) blocked++;
  assert.ok(blocked > 0, "a flood should hit the limit");
  const cb = await t.api("POST", "/api/public/payments/mpesa/callback/wrong-secret", {});
  assert.notEqual(cb.status, 429);
  rateLimit.resetAll();
});

test("the database refuses a second payout for the same order part", async () => {
  const s = (await t.pool.query(`SELECT id FROM sellers LIMIT 1`)).rows[0].id;
  const o = (await t.pool.query(`INSERT INTO orders (number, payment_method, currency, subtotal_cents, shipping_cents, discount_cents, total_cents, contact_name, contact_email, contact_phone, ship_recipient, ship_phone, ship_line1, ship_city, ship_country) VALUES ('RM-HARD1','cod','KES',100,0,0,100,'A','a@b.co','0711','A','0711','x','Iten','Kenya') RETURNING id`)).rows[0].id;
  const so = (await t.pool.query(`INSERT INTO seller_orders (order_id, seller_id, subtotal_cents, shipping_cents, discount_cents, total_cents, commission_bps) VALUES ($1,$2,100,0,0,100,1000) RETURNING id`, [o, s])).rows[0].id;
  const add = () => t.pool.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents) VALUES ($1,$2,'sale',90)`, [s, so]);
  await add();
  await assert.rejects(add, /ledger_one_sale_per_order/);
  await assert.rejects(t.pool.query(`INSERT INTO orders (number, payment_method, currency, subtotal_cents, shipping_cents, discount_cents, total_cents, contact_name, contact_email, contact_phone, ship_recipient, ship_phone, ship_line1, ship_city, ship_country) VALUES ('RM-HARD2','cod','KES',-5,0,0,-5,'A','a@b.co','0711','A','0711','x','Iten','Kenya')`), /orders_money_check/);
});

test("tracking works whatever case the order number is typed in", async () => {
  const email = "case@guest.test";
  const s = (await t.pool.query(`SELECT id FROM sellers LIMIT 1`)).rows[0].id;
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,'cap','Cap','published', now()) RETURNING id`, [s])).rows[0].id;
  const v = (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',500,5) RETURNING id`, [p])).rows[0].id;
  const dp = (await t.pool.query(`SELECT id FROM delivery_points WHERE type = 'pickup'`)).rows[0].id;
  require("../src/shared/middleware/rate-limit").rateLimit.resetAll();
  const o = (await t.api("POST", "/api/public/orders", { items: [{ variantId: v, quantity: 1 }], contact: { name: "Cas Guest", email, phone: "0722000000" }, deliveryPointId: dp })).body.data;
  const lower = await t.api("POST", "/api/public/track", { number: o.number.toLowerCase(), email: email.toUpperCase() });
  assert.equal(lower.status, 200); assert.equal(lower.body.data.number, o.number);
});
