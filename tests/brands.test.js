const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const PASS = "correct-horse-1";
let t, boss, sam, cust;

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const a = await createAccount({ email: "sam@x.test", name: "Sam", password: PASS, type: "vendor", verified: true });
  await createAccount({ email: "cora@x.test", name: "Cora", password: PASS, type: "customer", verified: true });
  const sid = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'sam','Sam Sports','Sam','sam@x.test','approved',1000) RETURNING id`, [a.id])).rows[0].id;
  for (const [slug, name, brand] of [["shoe", "Shoe", "Adidas"], ["cap", "Cap", "NIKE"], ["mat", "Mat", null]]) {
    const pid = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, brand, status, published_at) VALUES ($1,$2,$3,$4,'published', now()) RETURNING id`, [sid, slug, name, brand])).rows[0].id;
    await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',500,5)`, [pid]);
  }
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  boss = await login("boss@x.test", "staff"); sam = await login("sam@x.test", "vendor"); cust = await login("cora@x.test", "customer");
});
test.after(() => t.stop());

test("brands: staff add, edit, switch off and delete; the shop shows only the ones that are on", async () => {
  assert.equal((await t.api("GET", "/api/admin/brands", null, sam)).status, 403);
  assert.equal((await t.api("POST", "/api/admin/brands", { name: "Puma" }, cust)).status, 403);
  const seeded = (await t.api("GET", "/api/admin/brands", null, boss)).body.data;
  assert.deepEqual(seeded.map((b) => b.name), ["Adidas", "Nike", "Asics"]);
  assert.equal(seeded[0].productCount, 1); assert.equal(seeded[1].productCount, 1); // brand text matches whatever the case

  assert.equal((await t.api("POST", "/api/admin/brands", { name: "A" }, boss)).status, 400);
  assert.equal((await t.api("POST", "/api/admin/brands", { name: "adidas" }, boss)).status, 409);
  const made = await t.api("POST", "/api/admin/brands", { name: "Garmin", sortOrder: 40 }, boss);
  assert.equal(made.status, 201); assert.equal(made.body.data.slug, "garmin"); assert.equal(made.body.data.active, true);
  const id = made.body.data.id;
  assert.equal((await t.api("PATCH", `/api/admin/brands/${id}`, { name: "Nike" }, boss)).status, 409);
  assert.equal((await t.api("PATCH", `/api/admin/brands/${id}`, {}, boss)).status, 400);
  assert.equal((await t.api("PATCH", `/api/admin/brands/${id}`, { name: "Garmin Ltd", sortOrder: 5 }, boss)).body.data.name, "Garmin Ltd");
  assert.equal((await t.api("POST", "/api/admin/brands", { name: "Bad", imageDataUrl: "data:text/html;base64,PGI+" }, boss)).status, 400); // only real pictures

  let shop = (await t.api("GET", "/api/public/brands")).body.data;
  assert.deepEqual(shop.map((b) => b.name), ["Garmin Ltd", "Adidas", "Nike", "Asics"]); // order 5 comes first
  await t.api("PATCH", `/api/admin/brands/${id}`, { active: false }, boss);
  shop = (await t.api("GET", "/api/public/brands")).body.data;
  assert.ok(!shop.some((b) => b.name.startsWith("Garmin")));
  assert.equal((await t.api("DELETE", `/api/admin/brands/${id}`, null, boss)).status, 200);
  assert.equal((await t.api("DELETE", `/api/admin/brands/${id}`, null, boss)).status, 404);
  assert.ok((await t.pool.query(`SELECT 1 FROM audit_log WHERE action = 'brand.deleted'`)).rowCount === 1);
});

test("a brand's page lists only that brand's products", async () => {
  const names = async (q) => (await t.api("GET", `/api/public/products?${q}`)).body.data.map((p) => p.name);
  assert.deepEqual(await names("brand=adidas"), ["Shoe"]);
  assert.deepEqual(await names("brand=nike"), ["Cap"]);
  assert.deepEqual(await names("brand=asics"), []);
  assert.deepEqual(await names("brand=no-such-brand"), []);
  assert.equal((await names("")).length, 3);
});
