const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, advance, campPoint, pickupPoint } = require("./helpers");
const { rateLimit } = require("../src/shared/middleware/rate-limit");
const PASS = "correct-horse-1";
let t, boss, sam, cust;
const ids = {};

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const a = await createAccount({ email: "sam@x.test", name: "Sam Sports", password: PASS, type: "vendor", verified: true });
  const c = await createAccount({ email: "cora@x.test", name: "Cora C", password: PASS, type: "customer", verified: true });
  await t.pool.query(`INSERT INTO customers (account_id, phone) VALUES ($1,'0711000000')`, [c.id]);
  const sid = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'sam','Sam Sports','Sam','sam@x.test','approved',1000) RETURNING id`, [a.id])).rows[0].id;
  const pid = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,'jacket','Jacket','published', now()) RETURNING id`, [sid])).rows[0].id;
  ids.v = (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',5000,50) RETURNING id`, [pid])).rows[0].id;
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  boss = await login("boss@x.test", "staff"); sam = await login("sam@x.test", "vendor"); cust = await login("cora@x.test", "customer");
});
test.after(() => t.stop());

const guest = async (deliveryPointId, extra = {}) => {
  rateLimit.resetAll();
  return t.api("POST", "/api/public/orders", { items: [{ variantId: ids.v, quantity: 1 }], contact: { name: "Gus Guest", email: "gus@guest.test", phone: "0722000000" }, deliveryPointId, ...extra });
};

test("the team adds, edits, switches off and deletes delivery points; only staff may", async () => {
  const body = { name: "Test Camp", type: "camp", feeCents: 10000, estimatedDays: "Same day", active: true, sortOrder: 5 };
  assert.equal((await t.api("POST", "/api/admin/delivery-points", body, cust)).status, 403);
  assert.equal((await t.api("POST", "/api/admin/delivery-points", body, sam)).status, 403);
  assert.equal((await t.api("POST", "/api/admin/delivery-points", { ...body, feeCents: -1 }, boss)).status, 400);
  assert.equal((await t.api("POST", "/api/admin/delivery-points", { ...body, type: "airport" }, boss)).status, 400);
  const made = await t.api("POST", "/api/admin/delivery-points", body, boss);
  assert.equal(made.status, 201);
  assert.equal((await t.api("POST", "/api/admin/delivery-points", { ...body, name: "test camp" }, boss)).status, 409); // same name, any case
  const id = made.body.data.id;
  assert.ok((await t.api("GET", "/api/public/delivery-points")).body.data.some((p) => p.name === "Test Camp"));
  const edited = await t.api("PUT", `/api/admin/delivery-points/${id}`, { ...body, name: "Test Camp 2", feeCents: 15000 }, boss);
  assert.equal(edited.body.data.feeCents, 15000);

  // an order keeps its own copy of the name and fee
  const o = (await guest(id)).body.data;
  assert.equal(o.shippingCents, 15000); assert.equal(o.deliveryPoint.name, "Test Camp 2");
  await t.api("PUT", `/api/admin/delivery-points/${id}`, { ...body, name: "Renamed", feeCents: 99900, active: false }, boss);
  assert.ok(!(await t.api("GET", "/api/public/delivery-points")).body.data.some((p) => p.id === id)); // hidden once switched off
  assert.equal((await guest(id)).status, 400);
  const after = (await t.api("POST", "/api/public/track", { number: o.number, email: "gus@guest.test" })).body.data;
  assert.equal(after.shippingCents, 15000); assert.equal(after.deliveryPoint.name, "Test Camp 2");
  assert.equal((await t.api("DELETE", `/api/admin/delivery-points/${id}`, null, boss)).status, 200);
  assert.equal((await t.api("DELETE", `/api/admin/delivery-points/${id}`, null, boss)).status, 404);
  assert.equal((await t.api("POST", "/api/public/track", { number: o.number, email: "gus@guest.test" })).body.data.deliveryPoint.name, "Test Camp 2"); // old order unaffected
  assert.equal((await t.api("GET", "/api/admin/delivery-points", null, boss)).body.data.length, 9);
});

test("pickup is free and says 'ready for pickup'; a camp costs sh.100; both need a point", async () => {
  assert.equal((await guest(undefined)).status, 400);
  const camp = (await guest(await campPoint(t))).body.data;
  assert.equal(camp.shippingCents, 10000); assert.equal(camp.totalCents, 5000 + 10000);
  const pick = (await guest(await pickupPoint(t))).body.data;
  assert.equal(pick.shippingCents, 0); assert.equal(pick.totalCents, 5000); assert.equal(pick.deliveryPoint.type, "pickup");
  const so = pick.sellerOrders[0].id;
  assert.ok((await advance(t, sam, boss, so)).every((s) => s === 200));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("gus@guest.test") && /ready for pickup/.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("gus@guest.test") && /Thanks for collecting/.test(m.subject))));
  // the order email names where to collect from
  assert.ok(t.outbox.some((m) => m.to.includes("gus@guest.test") && /Collect from/.test(m.html) && /SportTechies/.test(m.html)));
});

test("staff can move every part of an order at once; the delivery fee is refunded only when everything is cancelled", async () => {
  // a second seller, so the order has two parts
  const { createAccount } = require("../src/shared/accounts");
  const a2 = await createAccount({ email: "ann@x.test", name: "Ann", password: PASS, type: "vendor", verified: true });
  const s2 = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,'ann','Ann Athletics','Ann','ann@x.test','approved',1000) RETURNING id`, [a2.id])).rows[0].id;
  const p2 = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,'shoe','Shoe','published', now()) RETURNING id`, [s2])).rows[0].id;
  const v2 = (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'42',4000,50) RETURNING id`, [p2])).rows[0].id;
  rateLimit.resetAll();
  const r = await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.v, quantity: 1 }, { variantId: v2, quantity: 1 }], contact: { name: "Gus Guest", email: "bulk@guest.test", phone: "0722000000" }, deliveryPointId: await campPoint(t), paymentMethod: "cod" });
  const o = r.body.data; assert.equal(o.totalCents, 5000 + 4000 + 10000);
  const login = async (email) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience: "vendor" })).body.token;
  const ann = await login("ann@x.test");
  for (const [tok, p] of [[sam, o.sellerOrders.find((x) => x.seller.name === "Sam Sports")], [ann, o.sellerOrders.find((x) => x.seller.name === "Ann Athletics")]]) assert.equal((await t.api("POST", `/api/vendor/orders/${p.id}/transition`, { action: "confirm" }, tok)).status, 200);
  const all = (action) => t.api("POST", `/api/admin/orders/${o.id}/step`, { action }, boss);
  assert.equal((await all("pack")).status, 409); // nothing received yet
  assert.equal((await all("explode")).status, 400);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/step`, { action: "receive" }, sam)).status, 403);
  for (const a of ["receive", "pack", "dispatch"]) assert.equal((await all(a)).status, 200);
  const done = await all("deliver");
  assert.deepEqual(done.body.data.sellerOrders.map((s) => s.status), ["delivered", "delivered"]);
  assert.ok(Array.isArray(done.body.data.payments) && "refundDueCents" in done.body.data); // same shape as the order page loads
  assert.equal(done.body.data.paymentStatus, "paid"); // cash collected once, when the last part is delivered

  // paid by invoice, everything cancelled: the whole parcel including the delivery fee comes back
  const inv = await (async () => { await t.api("PUT", "/api/admin/settings/payments", { methods: { cod: true, mpesa: false, paystack: false, invoice: true }, invoiceDueDays: 3, bank: { bankName: "", accountName: "", accountNumber: "", branch: "", swift: "", paybill: "", paybillAccount: "", till: "", instructions: "" } }, boss); rateLimit.resetAll();
    return (await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.v, quantity: 1 }], contact: { name: "Gus Guest", email: "inv@guest.test", phone: "0722000000" }, deliveryPointId: await campPoint(t), paymentMethod: "invoice" })).body.data; })();
  assert.equal(inv.totalCents, 15000);
  assert.equal((await t.api("POST", `/api/admin/orders/${inv.id}/payment`, { reference: "X1" }, boss)).status, 200);
  await t.api("POST", `/api/admin/orders/${inv.id}/seller-orders/${inv.sellerOrders[0].id}/cancel`, { reason: "Seller unreachable" }, boss);
  const view = (await t.api("GET", `/api/admin/orders/${inv.id}`, null, boss)).body.data;
  assert.equal(view.refundDueCents, 15000); // items 50.00 + delivery 100.00
  assert.equal((await t.api("POST", `/api/admin/orders/${inv.id}/refund`, { amountCents: 15000, reference: "R1" }, boss)).status, 200);
  assert.equal((await t.api("GET", `/api/admin/orders/${inv.id}`, null, boss)).body.data.refundDueCents, 0);
});
