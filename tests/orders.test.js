const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor } = require("./helpers");

const PASS = "correct-horse-1";
let t, boss, cust, other, unverified, sam, ann;
const ids = {};

async function seller(name, email) {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name, password: PASS, type: "vendor", verified: true });
  const id = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,$2,$3,$3,$4,'approved',1200) RETURNING id`, [a.id, name.toLowerCase().replace(/\W+/g, "-"), name, email])).rows[0].id;
  return { accountId: a.id, id };
}
async function product(sellerId, name, variants, status = "published") {
  const slug = name.toLowerCase().replace(/\W+/g, "-");
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,$2,$3,$4, now()) RETURNING id`, [sellerId, slug, name, status])).rows[0].id;
  await t.pool.query(`INSERT INTO product_images (product_id, url) VALUES ($1,$2)`, [p, `https://res.test/${slug}.jpg`]);
  const out = [];
  for (const [label, price, stock, track = true] of variants)
    out.push((await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock, track_stock) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [p, label, price, stock, track])).rows[0].id);
  return out;
}
const stockOf = async (id) => (await t.pool.query(`SELECT stock FROM product_variants WHERE id = $1`, [id])).rows[0].stock;
const login = async (email, audience = "customer") => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
async function customer(email, verified = true) {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name: "Cora Customer", password: PASS, type: "customer", verified });
  await t.pool.query(`INSERT INTO customers (account_id, phone) VALUES ($1,'0711000000')`, [a.id]);
  return a;
}
const addr = async (token) => (await t.api("POST", "/api/customer/addresses", { recipient: "Cora C", phone: "0711000000", line1: "5 Ngong Rd", city: "Nairobi", country: "Kenya" }, token)).body.data.id;

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  await customer("cora@x.test"); await customer("other@x.test"); await customer("unv@x.test", false);
  ids.sam = await seller("Sam Sports", "sam@x.test");
  ids.ann = await seller("Ann Athletics", "ann@x.test");
  [ids.jacket] = await product(ids.sam.id, "Trail Jacket", [["M", 4500, 5]]);
  [ids.mat] = await product(ids.sam.id, "Yoga Mat", [["Std", 1500, 0, false]]);
  [ids.shoe, ids.shoe2] = await product(ids.ann.id, "Road Shoe", [["42", 9000, 3], ["43", 9000, 1]]);
  [ids.draft] = await product(ids.ann.id, "Draft Cap", [["One", 500, 9]], "draft");
  boss = await login("boss@x.test", "staff"); cust = await login("cora@x.test"); other = await login("other@x.test");
  unverified = await login("unv@x.test"); sam = await login("sam@x.test", "vendor"); ann = await login("ann@x.test", "vendor");
});
test.after(() => t.stop());

test("cart pricing uses live prices, caps by stock and charges delivery once per seller", async () => {
  await t.api("PUT", "/api/admin/settings/checkout", { shippingCents: 300, freeOverCents: 10000 }, boss);
  const r = (await t.api("POST", "/api/public/cart", { items: [{ variantId: ids.jacket, quantity: 2 }, { variantId: ids.jacket, quantity: 1 }, { variantId: ids.shoe, quantity: 9 }, { variantId: ids.draft, quantity: 1 }, { variantId: "11111111-1111-4111-8111-111111111111", quantity: 1 }] })).body;
  assert.equal(r.lines.length, 4); // the two jacket lines merge
  assert.equal(r.lines.find((l) => l.variantId === ids.jacket).quantity, 3);
  assert.equal(r.lines.find((l) => l.variantId === ids.shoe).available, 3);
  assert.equal(r.lines.filter((l) => l.gone).length, 2); // draft product + unknown id
  assert.equal(r.lines.find((l) => l.variantId === ids.jacket).seller.email, undefined);
  const sam = r.groups.find((g) => g.seller.name === "Sam Sports"), ann = r.groups.find((g) => g.seller.name === "Ann Athletics");
  assert.equal(sam.subtotalCents, 13500); assert.equal(sam.shippingCents, 0); // free over 100.00
  assert.equal(ann.subtotalCents, 27000); assert.equal(ann.shippingCents, 0);
  const small = (await t.api("POST", "/api/public/cart", { items: [{ variantId: ids.mat, quantity: 1 }, { variantId: ids.shoe2, quantity: 1 }] })).body;
  assert.equal(small.shippingCents, 600); assert.equal(small.totalCents, 1500 + 9000 + 600);
  assert.equal((await t.api("POST", "/api/public/cart", { items: [{ variantId: "nope", quantity: 1 }] })).status, 400);
});

test("placing an order splits it per seller, takes stock and sends emails", async () => {
  const address = await addr(cust);
  const r = await t.api("POST", "/api/customer/orders", { addressId: address, note: "Call first", items: [{ variantId: ids.jacket, quantity: 2 }, { variantId: ids.mat, quantity: 1 }, { variantId: ids.shoe, quantity: 1 }] }, cust);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = r.body.data;
  assert.match(o.number, /^RM-\d+$/);
  assert.equal(o.sellerOrders.length, 2);
  assert.equal(o.subtotalCents, 9000 + 1500 + 9000); assert.equal(o.shippingCents, 300); // Sam's 105.00 ships free, Ann's 90.00 pays 3.00
  assert.equal(o.totalCents, o.subtotalCents + o.shippingCents);
  const samPart = o.sellerOrders.find((s) => s.seller.name === "Sam Sports");
  assert.equal(samPart.status, "pending"); assert.equal(samPart.items.length, 2);
  assert.equal(samPart.items.find((i) => i.name === "Trail Jacket").lineTotalCents, 9000);
  assert.equal(o.shipTo.line1, "5 Ngong Rd"); assert.equal(o.note, "Call first");
  assert.equal(await stockOf(ids.jacket), 3); assert.equal(await stockOf(ids.mat), 0); // untracked item never changes
  assert.equal(await stockOf(ids.shoe), 2);
  const mv = (await t.pool.query(`SELECT delta, reason, note FROM stock_movements WHERE variant_id = $1 ORDER BY id DESC LIMIT 1`, [ids.jacket])).rows[0];
  assert.deepEqual(mv, { delta: -2, reason: "order", note: o.number });
  assert.equal((await t.pool.query(`SELECT commission_bps FROM seller_orders WHERE id = $1`, [samPart.id])).rows[0].commission_bps, 1200);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("cora@x.test") && m.subject.includes(o.number))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /New order/.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("ann@x.test") && /New order/.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("boss@x.test") && /New order/.test(m.subject))));
  // price changes later do not rewrite history
  await t.pool.query(`UPDATE product_variants SET price_cents = 9999 WHERE id = $1`, [ids.jacket]);
  assert.equal((await t.api("GET", `/api/customer/orders/${o.number}`, null, cust)).body.data.sellerOrders.find((s) => s.seller.name === "Sam Sports").items.find((i) => i.name === "Trail Jacket").unitPriceCents, 4500);
  await t.pool.query(`UPDATE product_variants SET price_cents = 4500 WHERE id = $1`, [ids.jacket]);
  ids.order = o;
});

test("checkout refuses bad carts without touching stock", async () => {
  const address = await addr(cust);
  const place = (items, token = cust, a = address) => t.api("POST", "/api/customer/orders", { addressId: a, items }, token);
  assert.equal((await place([])).status, 400);
  assert.equal((await t.api("POST", "/api/customer/orders", { addressId: address, items: [{ variantId: ids.jacket, quantity: 1 }] })).status, 401);
  const unvAddress = await addr(unverified);
  const u = await place([{ variantId: ids.jacket, quantity: 1 }], unverified, unvAddress);
  assert.equal(u.status, 403); assert.equal(u.body.code, "email_unverified");
  assert.equal((await place([{ variantId: ids.jacket, quantity: 1 }], other)).status, 400); // someone else's address
  const over = await place([{ variantId: ids.mat, quantity: 1 }, { variantId: ids.jacket, quantity: 4 }]);
  assert.equal(over.status, 409); assert.match(over.body.message, /Only 3 left/);
  assert.equal(await stockOf(ids.jacket), 3); // the untracked mat in the same cart did not partly go through
  assert.equal((await place([{ variantId: ids.draft, quantity: 1 }])).status, 409);
  await t.pool.query(`UPDATE sellers SET status = 'suspended' WHERE id = $1`, [ids.ann.id]);
  assert.equal((await place([{ variantId: ids.shoe, quantity: 1 }])).status, 409);
  await t.pool.query(`UPDATE sellers SET status = 'approved' WHERE id = $1`, [ids.ann.id]);
});

test("two shoppers cannot buy the last pair", async () => {
  const [a, b] = [await addr(cust), await addr(other)];
  const [r1, r2] = await Promise.all([
    t.api("POST", "/api/customer/orders", { addressId: a, items: [{ variantId: ids.shoe2, quantity: 1 }] }, cust),
    t.api("POST", "/api/customer/orders", { addressId: b, items: [{ variantId: ids.shoe2, quantity: 1 }] }, other),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);
  assert.equal(await stockOf(ids.shoe2), 0);
});

test("customers see only their own orders and can cancel until the seller confirms", async () => {
  const o = ids.order;
  assert.equal((await t.api("GET", `/api/customer/orders/${o.number}`, null, other)).status, 404);
  const mine = (await t.api("GET", "/api/customer/orders", null, cust)).body.data;
  assert.ok(mine.some((x) => x.number === o.number));
  assert.equal((await t.api("GET", "/api/customer/orders", null, other)).body.data.some((x) => x.number === o.number), false);
  const annPart = o.sellerOrders.find((s) => s.seller.name === "Ann Athletics");
  assert.equal((await t.api("POST", `/api/customer/orders/${o.number}/seller-orders/${annPart.id}/cancel`, {}, other)).status, 404);
  const c = await t.api("POST", `/api/customer/orders/${o.number}/seller-orders/${annPart.id}/cancel`, { reason: "Changed my mind" }, cust);
  assert.equal(c.status, 200);
  assert.equal(c.body.data.sellerOrders.find((s) => s.id === annPart.id).status, "cancelled");
  assert.equal(await stockOf(ids.shoe), 3); // back on the shelf
  assert.equal((await t.api("POST", `/api/customer/orders/${o.number}/seller-orders/${annPart.id}/cancel`, {}, cust)).status, 409);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("ann@x.test") && /cancelled/.test(m.subject))));
  const samPart = o.sellerOrders.find((s) => s.seller.name === "Sam Sports");
  await t.pool.query(`UPDATE seller_orders SET status = 'confirmed' WHERE id = $1`, [samPart.id]);
  assert.equal((await t.api("POST", `/api/customer/orders/${o.number}/seller-orders/${samPart.id}/cancel`, {}, cust)).status, 409);
  assert.equal(await stockOf(ids.jacket), 3);
});

test("sellers see only their own orders, with delivery details; admins see everything", async () => {
  const o = ids.order;
  const samList = (await t.api("GET", "/api/vendor/orders", null, sam)).body;
  assert.ok(samList.data.some((x) => x.number === o.number));
  const samPart = o.sellerOrders.find((s) => s.seller.name === "Sam Sports");
  const d = (await t.api("GET", `/api/vendor/orders/${samPart.id}`, null, sam)).body.data;
  assert.equal(d.shipTo.line1, "5 Ngong Rd"); assert.equal(d.customer.phone, "0711000000"); assert.equal(d.items.length, 2);
  assert.equal(d.items.some((i) => i.name === "Road Shoe"), false);
  assert.equal((await t.api("GET", `/api/vendor/orders/${samPart.id}`, null, ann)).status, 404);
  assert.equal((await t.api("GET", "/api/vendor/orders?status=cancelled", null, ann)).body.total, 1);
  assert.equal((await t.api("GET", "/api/vendor/orders", null, cust)).status, 403);
  const adm = (await t.api("GET", "/api/admin/orders?q=" + o.number, null, boss)).body;
  assert.equal(adm.total, 1); assert.equal(adm.data[0].parts.length, 2);
  assert.equal((await t.api("GET", `/api/admin/orders/${o.id}`, null, boss)).body.data.sellerOrders.length, 2);
  assert.equal((await t.api("GET", "/api/admin/orders", null, cust)).status, 403);
  assert.equal((await t.api("GET", "/api/vendor/summary", null, sam)).body.data.orders.confirmed, 1);
});
