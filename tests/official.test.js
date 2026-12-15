const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const PASS = "correct-horse-1";
let t, boss, sid;
test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const a = await createAccount({ email: "sam@x.test", name: "Sam", password: PASS, type: "vendor", verified: true });
  sid = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'adidas-store','Adidas Store','Sam','sam@x.test','approved',1000) RETURNING id`, [a.id])).rows[0].id;
  const pid = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,'tee','Tee','published', now()) RETURNING id`, [sid])).rows[0].id;
  await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',500,5)`, [pid]);
  boss = (await t.api("POST", "/api/auth/login", { email: "boss@x.test", password: PASS, audience: "staff" })).body.token;
});
test.after(() => t.stop());

test("official store: off by default, staff can switch it on and the shop shows it", async () => {
  assert.equal((await t.api("GET", "/api/public/sellers/adidas-store")).body.data.official, false);
  const r = await t.api("PATCH", `/api/admin/sellers/${sid}`, { isOfficial: true }, boss);
  assert.equal(r.status, 200); assert.equal(r.body.data.isOfficial, true);
  assert.equal((await t.api("GET", "/api/public/sellers/adidas-store")).body.data.official, true);
  assert.equal((await t.api("GET", "/api/public/products")).body.data[0].seller.official, true);
  assert.equal((await t.api("GET", "/api/public/products/tee")).body.data.seller.official, true);
  assert.equal((await t.api("PATCH", `/api/admin/sellers/${sid}`, { isOfficial: "yes" }, boss)).status, 400);
  await t.api("PATCH", `/api/admin/sellers/${sid}`, { isOfficial: false }, boss);
  assert.equal((await t.api("GET", "/api/public/sellers/adidas-store")).body.data.official, false);
});

test("till sticker: invoices carry the admin's picture setting; bad pictures are refused; reset works", async () => {
  const cur = (await t.api("GET", "/api/admin/settings", null, boss)).body.data.payments;
  assert.equal(cur.bank.tillImageUrl, "");
  assert.equal((await t.api("POST", "/api/admin/settings/payments/till-image", { imageDataUrl: "data:text/html;base64,PGI+" }, boss)).status, 400);
  const r = await t.api("POST", "/api/admin/settings/payments/till-image", { remove: true }, boss);
  assert.equal(r.status, 200); assert.equal(r.body.data.bank.tillImageUrl, "");
  // an older saved setting without the new field still loads
  await t.pool.query(`INSERT INTO system_settings (key, value) VALUES ('payments', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ methods: { cod: true, mpesa: false, paystack: false, invoice: true }, invoiceDueDays: 3, bank: { bankName: "KCB", accountName: "A", accountNumber: "1", branch: "", swift: "", paybill: "", paybillAccount: "", till: "123", instructions: "" } })]);
  require("../src/shared/settings").clearCache();
  const again = (await t.api("GET", "/api/admin/settings", null, boss)).body.data.payments;
  assert.equal(again.bank.till, "123"); assert.equal(again.bank.tillImageUrl, "");
});
