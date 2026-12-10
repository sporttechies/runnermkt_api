const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor } = require("./helpers");

const PASS = "correct-horse-1";
let t, boss, cust, sam, ann;
const ids = {};

async function seller(name, email) {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name, password: PASS, type: "vendor", verified: true });
  const id = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,$2,$3,$3,$4,'approved',1200) RETURNING id`, [a.id, name.toLowerCase().replace(/\W+/g, "-"), name, email])).rows[0].id;
  return { accountId: a.id, id };
}
async function variant(sellerId, name, price, stock) {
  const slug = name.toLowerCase().replace(/\W+/g, "-");
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,$2,$3,'published', now()) RETURNING id`, [sellerId, slug, name])).rows[0].id;
  return (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',$2,$3) RETURNING id`, [p, price, stock])).rows[0].id;
}
const stockOf = async (id) => (await t.pool.query(`SELECT stock FROM product_variants WHERE id = $1`, [id])).rows[0].stock;
const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
let address;
async function order(items) {
  const r = await t.api("POST", "/api/customer/orders", { addressId: address, items }, cust);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data;
}
const act = (token, id, body) => t.api("POST", `/api/vendor/orders/${id}/transition`, body, token);

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const c = await createAccount({ email: "cora@x.test", name: "Cora Customer", password: PASS, type: "customer", verified: true });
  await t.pool.query(`INSERT INTO customers (account_id, phone) VALUES ($1,'0711000000')`, [c.id]);
  ids.sam = await seller("Sam Sports", "sam@x.test"); ids.ann = await seller("Ann Athletics", "ann@x.test");
  ids.jacket = await variant(ids.sam.id, "Trail Jacket", 4500, 10);
  ids.shoe = await variant(ids.ann.id, "Road Shoe", 9000, 10);
  boss = await login("boss@x.test", "staff"); cust = await login("cora@x.test", "customer"); sam = await login("sam@x.test", "vendor"); ann = await login("ann@x.test", "vendor");
  address = (await t.api("POST", "/api/customer/addresses", { recipient: "Cora C", phone: "0711000000", line1: "5 Ngong Rd", city: "Nairobi", country: "Kenya" }, cust)).body.data.id;
});
test.after(() => t.stop());

test("a seller walks an order through confirm, ship and deliver, and the customer is told each time", async () => {
  const o = await order([{ variantId: ids.jacket, quantity: 2 }]); // 90.00 for Sam
  const part = o.sellerOrders[0];
  ids.first = { o, part };
  // wrong order of steps and wrong seller are refused
  assert.equal((await act(sam, part.id, { action: "ship" })).status, 409);
  assert.equal((await act(sam, part.id, { action: "deliver" })).status, 409);
  assert.equal((await act(ann, part.id, { action: "confirm" })).status, 404);
  assert.equal((await t.api("POST", `/api/vendor/orders/${part.id}/transition`, { action: "confirm" }, cust)).status, 403);
  assert.equal((await act(sam, part.id, { action: "explode" })).status, 400);

  const c = await act(sam, part.id, { action: "confirm" });
  assert.equal(c.status, 200); assert.equal(c.body.data.status, "confirmed");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("cora@x.test") && /was confirmed/.test(m.subject))));
  const s = await act(sam, part.id, { action: "ship", carrier: "G4S Courier", trackingRef: "TRK-99" });
  assert.equal(s.body.data.status, "shipped"); assert.equal(s.body.data.trackingRef, "TRK-99");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("cora@x.test") && /on its way/.test(m.subject) && /TRK-99/.test(m.text + m.html))));

  // the customer sees tracking and the timeline but never the commission
  const mine = (await t.api("GET", `/api/customer/orders/${o.number}`, null, cust)).body.data.sellerOrders[0];
  assert.equal(mine.carrier, "G4S Courier"); assert.deepEqual(mine.timeline.map((e) => e.status), ["pending", "confirmed", "shipped"]);
  assert.equal(mine.commissionCents, undefined); assert.equal(mine.commissionBps, undefined);

  // a rate change after checkout does not change this order's commission (12% of 90.00 = 10.80)
  await t.pool.query(`UPDATE sellers SET commission_bps = 5000 WHERE id = $1`, [ids.sam.id]);
  const d = await act(sam, part.id, { action: "deliver" });
  assert.equal(d.body.data.status, "delivered"); assert.equal(d.body.data.commissionCents, 1080);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("cora@x.test") && /was delivered/.test(m.subject))));
  assert.equal((await act(sam, part.id, { action: "deliver" })).status, 409); // cannot be charged twice
  assert.equal((await act(sam, part.id, { action: "cancel", reason: "oops" })).status, 409);
  const ledger = (await t.pool.query(`SELECT kind, amount_cents FROM ledger_entries WHERE seller_id = $1`, [ids.sam.id])).rows;
  assert.deepEqual(ledger, [{ kind: "commission", amount_cents: -1080 }]);
  await t.pool.query(`UPDATE sellers SET commission_bps = 1200 WHERE id = $1`, [ids.sam.id]);
});

test("cancelling needs a reason, puts stock back and emails the customer", async () => {
  const before = await stockOf(ids.jacket);
  const o = await order([{ variantId: ids.jacket, quantity: 3 }]);
  const part = o.sellerOrders[0];
  assert.equal(await stockOf(ids.jacket), before - 3);
  assert.equal((await act(sam, part.id, { action: "cancel" })).status, 400);
  const r = await act(sam, part.id, { action: "cancel", reason: "Out of that size" });
  assert.equal(r.status, 200); assert.equal(r.body.data.status, "cancelled");
  assert.equal(await stockOf(ids.jacket), before);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("cora@x.test") && /cancelled/.test(m.subject) && /Out of that size/.test(m.text + m.html))));
  assert.equal((await t.pool.query(`SELECT count(*)::int AS n FROM ledger_entries WHERE seller_order_id = $1`, [part.id])).rows[0].n, 0);
  assert.equal((await t.api("GET", `/api/customer/orders/${o.number}`, null, cust)).body.data.sellerOrders[0].cancelReason, "Out of that size");
});

test("a suspended seller cannot move orders; the team can cancel up to delivery", async () => {
  const o = await order([{ variantId: ids.shoe, quantity: 1 }]);
  const part = o.sellerOrders[0];
  await act(ann, part.id, { action: "confirm" }); await act(ann, part.id, { action: "ship" });
  await t.pool.query(`UPDATE sellers SET status = 'suspended' WHERE id = $1`, [ids.ann.id]);
  assert.equal((await act(ann, part.id, { action: "deliver" })).status, 403);
  await t.pool.query(`UPDATE sellers SET status = 'approved' WHERE id = $1`, [ids.ann.id]);
  const stock = await stockOf(ids.shoe);
  assert.equal((await act(ann, part.id, { action: "cancel", reason: "Lost it" })).status, 409); // sellers can't cancel once shipped
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/seller-orders/${part.id}/cancel`, { reason: "" }, boss)).status, 400);
  const wrong = await t.api("POST", `/api/admin/orders/${ids.first.o.id}/seller-orders/${part.id}/cancel`, { reason: "Seller unreachable" }, boss);
  assert.equal(wrong.status, 404);
  const c = await t.api("POST", `/api/admin/orders/${o.id}/seller-orders/${part.id}/cancel`, { reason: "Seller unreachable" }, boss);
  assert.equal(c.status, 200); assert.equal(c.body.data.sellerOrders[0].status, "cancelled"); assert.equal(c.body.data.sellerOrders[0].cancelledBy, "admin");
  assert.equal(await stockOf(ids.shoe), stock + 1);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("ann@x.test") && /cancelled/.test(m.subject))));
  assert.equal((await t.api("POST", `/api/admin/orders/${ids.first.o.id}/seller-orders/${ids.first.part.id}/cancel`, { reason: "Too late" }, boss)).status, 409); // delivered
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/seller-orders/${part.id}/cancel`, { reason: "x" }, cust)).status, 403);
});

test("sellers see earnings and what they owe; the team records payments and adjustments", async () => {
  // a second delivered order, 90.00 + 45.00 items => 12% = 16.20 more
  const o = await order([{ variantId: ids.jacket, quantity: 3 }]);
  const p = o.sellerOrders[0];
  for (const action of ["confirm", "ship", "deliver"]) await act(sam, p.id, { action });
  const e = (await t.api("GET", "/api/vendor/earnings", null, sam)).body;
  assert.equal(e.summary.deliveredOrders, 2); assert.equal(e.summary.salesCents, 9000 + 13500);
  assert.equal(e.summary.commissionCents, 1080 + 1620); assert.equal(e.summary.balanceCents, -2700);
  assert.equal(e.summary.netCents, 22500 - 2700); assert.equal(e.commissionPercent, 12);
  assert.equal(e.entries.length, 2); assert.match(e.entries[0].orderNumber, /^RM-/);
  assert.equal((await t.api("GET", "/api/vendor/earnings", null, ann)).body.summary.balanceCents, 0);

  const fin = (await t.api("GET", "/api/admin/finance", null, boss)).body;
  const row = fin.data.find((r) => r.name === "Sam Sports");
  assert.equal(row.balanceCents, -2700); assert.equal(fin.totals.owedToUsCents, 2700); assert.equal(fin.totals.commissionCents, 2700);
  assert.equal(fin.data[0].name, "Sam Sports"); // most owed first

  const post = (body, token = boss) => t.api("POST", `/api/admin/finance/${ids.sam.id}/entries`, body, token);
  assert.equal((await post({ kind: "payment_in", amountCents: -5 })).status, 400);
  assert.equal((await post({ kind: "payment_in", amountCents: 0 })).status, 400);
  assert.equal((await post({ kind: "adjustment", amountCents: 100 })).status, 400); // needs a note
  assert.equal((await post({ kind: "commission", amountCents: 100 })).status, 400);
  assert.equal((await post({ kind: "payment_in", amountCents: 1000 }, cust)).status, 403);
  assert.equal((await post({ kind: "payment_in", amountCents: 1000 }, sam)).status, 403);
  assert.equal((await post({ kind: "payment_in", amountCents: 1, note: null, reference: null })).status, 201); // blank boxes arrive as null
  assert.equal((await post({ kind: "payment_out", amountCents: 1 })).status, 201);
  const paid = await post({ kind: "payment_in", amountCents: 2000, reference: "MPESA-QWE123", note: "Part payment" });
  assert.equal(paid.status, 201); assert.equal(paid.body.summary.balanceCents, -700);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /recorded your payment/.test(m.subject) && /still|now owe/i.test(m.text))));
  const out = await post({ kind: "payment_out", amountCents: 1000 });
  assert.equal(out.body.summary.balanceCents, -1700); // us paying them out increases what they owe
  const adj = await post({ kind: "adjustment", amountCents: 1700, note: "Waived by the owner" });
  assert.equal(adj.body.summary.balanceCents, 0);
  const detail = (await t.api("GET", `/api/admin/finance/${ids.sam.id}`, null, boss)).body;
  assert.equal(detail.entries.length, 7); assert.equal(detail.summary.balanceCents, 0); assert.equal(detail.seller.commissionPercent, 12);
  assert.equal((await t.api("GET", `/api/admin/finance/${ids.sam.id}`, null, sam)).status, 403);
  const log = (await t.api("GET", "/api/admin/audit", null, boss)).body;
  assert.ok(JSON.stringify(log).includes("finance"));
});
