const test = require("node:test");
const assert = require("node:assert/strict");
const { start, pickupPoint } = require("./helpers");
const PASS = "correct-horse-1";
let t, cora, dan, v = [];

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email: "sam@x.test", name: "Sam", password: PASS, type: "vendor", verified: true });
  await createAccount({ email: "cora@x.test", name: "Cora", password: PASS, type: "customer", verified: true });
  await createAccount({ email: "dan@x.test", name: "Dan", password: PASS, type: "customer", verified: true });
  await createAccount({ email: "sam@x.test".replace("sam", "boss"), name: "Boss", password: PASS, type: "owner", verified: true });
  const sid = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'sam','Sam Sports','Sam','sam@x.test','approved',1000) RETURNING id`, [a.id])).rows[0].id;
  const pid = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,'shoe','Shoe','published', now()) RETURNING id`, [sid])).rows[0].id;
  for (const l of ["S", "M", "L"]) v.push((await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,$2,500,50) RETURNING id`, [pid, l])).rows[0].id);
  const login = async (email) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience: "customer" })).body.token;
  cora = await login("cora@x.test"); dan = await login("dan@x.test");
});
test.after(() => t.stop());

test("the saved cart follows the customer: replace, merge on sign-in, private to the owner", async () => {
  assert.equal((await t.api("GET", "/api/customer/cart")).status, 401);
  assert.deepEqual((await t.api("GET", "/api/customer/cart", null, cora)).body.items, []);

  // Device A saves a cart (a variant that does not exist is dropped, duplicates collapse)
  const put = await t.api("PUT", "/api/customer/cart", { items: [{ variantId: v[0], quantity: 2 }, { variantId: v[0], quantity: 3 }, { variantId: v[1], quantity: 1 }, { variantId: "11111111-1111-4111-8111-111111111111", quantity: 1 }] }, cora);
  assert.equal(put.status, 200);
  const q = (items) => Object.fromEntries(items.map((i) => [i.variantId, i.quantity]));
  assert.deepEqual(q(put.body.items), { [v[0]]: 3, [v[1]]: 1 });

  // Device B signs in holding a guest cart: union, larger quantity wins
  const merged = await t.api("POST", "/api/customer/cart/merge", { items: [{ variantId: v[1], quantity: 4 }, { variantId: v[2], quantity: 1 }, { variantId: v[0], quantity: 1 }] }, cora);
  assert.deepEqual(q(merged.body.items), { [v[0]]: 3, [v[1]]: 4, [v[2]]: 1 });
  assert.deepEqual(q((await t.api("GET", "/api/customer/cart", null, cora)).body.items), { [v[0]]: 3, [v[1]]: 4, [v[2]]: 1 });

  // Not shared with anyone else, and bad input is refused
  assert.deepEqual((await t.api("GET", "/api/customer/cart", null, dan)).body.items, []);
  assert.equal((await t.api("PUT", "/api/customer/cart", { items: [{ variantId: v[0], quantity: 0 }] }, cora)).status, 400);
  assert.equal((await t.api("PUT", "/api/customer/cart", { items: [{ variantId: "x", quantity: 1 }] }, cora)).status, 400);

  // Emptying it empties it
  assert.deepEqual((await t.api("PUT", "/api/customer/cart", { items: [] }, cora)).body.items, []);
});

test("ordering removes the ordered items from the saved cart, other lines stay", async () => {
  await t.api("PUT", "/api/customer/cart", { items: [{ variantId: v[0], quantity: 1 }, { variantId: v[1], quantity: 2 }] }, cora);
  const r = await t.api("POST", "/api/customer/orders", { deliveryPointId: await pickupPoint(t), phone: "0712345678", items: [{ variantId: v[0], quantity: 1 }] }, cora);
  assert.equal(r.status, 201);
  const left = (await t.api("GET", "/api/customer/cart", null, cora)).body.items;
  assert.deepEqual(left.map((i) => i.variantId), [v[1]]);
});
