const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, advance, pickupPoint } = require("./helpers");

const PASS = "correct-horse-1";
let t, boss, sam, cust;
const ids = {};

async function seller(name, email) {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name, password: PASS, type: "vendor", verified: true });
  const id = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,$2,$3,$3,$4,'approved',1000) RETURNING id`, [a.id, name.toLowerCase().replace(/\W+/g, "-"), name, email])).rows[0].id;
  return { accountId: a.id, id };
}
async function variant(sellerId, name, price, stock) {
  const slug = name.toLowerCase().replace(/\W+/g, "-");
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,$2,$3,'published', now()) RETURNING id`, [sellerId, slug, name])).rows[0].id;
  const v = (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',$2,$3) RETURNING id`, [p, price, stock])).rows[0].id;
  return { productId: p, variantId: v, slug };
}
const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
const stockOf = async (id) => (await t.pool.query(`SELECT stock FROM product_variants WHERE id = $1`, [id])).rows[0].stock;
const contact = { name: "Gus Guest", email: "Gus@Guest.test", phone: "0722000000" };
const dp = {}; // filled in once the database exists
const { rateLimit } = require("../src/shared/middleware/rate-limit");
const guestOrder = (items, extra = {}) => (rateLimit.resetAll(), t.api("POST", "/api/public/orders", { items, contact, ...dp, ...extra }));
const act = (token, id, body) => t.api("POST", `/api/vendor/orders/${id}/transition`, body, token);

test.before(async () => {
  t = await start();
  dp.deliveryPointId = await pickupPoint(t);
  const raw = t.api;
  t.api = (m, p, ...r) => { if (/^\/api\/public\/(track|orders)/.test(p) && !/rate limited/.test(process.env.CASE || "")) rateLimit.resetAll(); return raw(m, p, ...r); };
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const c = await createAccount({ email: "cora@x.test", name: "Cora Customer", password: PASS, type: "customer", verified: true });
  await t.pool.query(`INSERT INTO customers (account_id, phone) VALUES ($1,'0711000000')`, [c.id]);
  ids.sam = await seller("Sam Sports", "sam@x.test");
  ids.jacket = await variant(ids.sam.id, "Trail Jacket", 5000, 20);
  ids.cap = await variant(ids.sam.id, "Run Cap", 1000, 20);
  boss = await login("boss@x.test", "staff"); sam = await login("sam@x.test", "vendor"); cust = await login("cora@x.test", "customer");
});
test.after(() => t.stop());

test("guest ordering is rate limited", async () => {
  process.env.CASE = "rate limited";
  rateLimit.resetAll();
  let last;
  for (let i = 0; i < 8; i++) last = await t.api("POST", "/api/public/orders", { items: [], contact, ...dp });
  assert.equal(last.status, 429);
  process.env.CASE = "";
  rateLimit.resetAll();
});

test("a guest can order without an account and gets an email with a tracking link", async () => {
  const r = await guestOrder([{ variantId: ids.jacket.variantId, quantity: 2 }]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = r.body.data;
  assert.equal(o.guest, true); assert.equal(o.totalCents, 10000); assert.equal(o.contact.email, "gus@guest.test");
  assert.equal(o.shipTo.recipient, "Gus Guest");
  assert.equal(await stockOf(ids.jacket.variantId), 18);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("gus@guest.test") && /track\?number=RM-\d+&email=gus%40guest\.test/.test(m.text + m.html))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /New order/.test(m.subject))));
  ids.g1 = o;
  // bad input is refused
  assert.equal((await t.api("POST", "/api/public/orders", { items: [], contact, ...dp })).status, 400);
  assert.equal((await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.jacket.variantId, quantity: 1 }], contact: { ...contact, email: "nope" }, ...dp })).status, 400);
  assert.equal((await guestOrder([{ variantId: ids.jacket.variantId, quantity: 500 }])).status, 400);
});

test("tracking needs the right number and email, and says the same thing for both mistakes", async () => {
  const ok = await t.api("POST", "/api/public/track", { number: ids.g1.number.toLowerCase(), email: " GUS@guest.test " });
  assert.equal(ok.status, 200); assert.equal(ok.body.data.number, ids.g1.number);
  assert.equal(ok.body.data.sellerOrders[0].status, "pending");
  const a = await t.api("POST", "/api/public/track", { number: ids.g1.number, email: "other@x.test" });
  const b = await t.api("POST", "/api/public/track", { number: "RM-99999", email: "gus@guest.test" });
  assert.equal(a.status, 404); assert.equal(b.status, 404); assert.equal(a.body.message, b.body.message);
  assert.equal((await t.api("POST", "/api/public/track", {})).status, 404);
});

test("a guest can cancel while pending; stock comes back; the seller is told", async () => {
  const r = await guestOrder([{ variantId: ids.cap.variantId, quantity: 3 }]);
  const o = r.body.data;
  assert.equal(await stockOf(ids.cap.variantId), 17);
  const wrong = await t.api("POST", "/api/public/track/cancel", { number: o.number, email: "x@x.test", sellerOrderId: o.sellerOrders[0].id });
  assert.equal(wrong.status, 404);
  const c = await t.api("POST", "/api/public/track/cancel", { number: o.number, email: contact.email, sellerOrderId: o.sellerOrders[0].id, reason: "Changed my mind" });
  assert.equal(c.status, 200); assert.equal(c.body.data.sellerOrders[0].status, "cancelled");
  assert.equal(await stockOf(ids.cap.variantId), 20);
  assert.equal(c.body.data.sellerOrders[0].timeline.at(-1).by, "guest");
});

test("guest orders show up in a customer's account once the same email is confirmed", async () => {
  const mine = await guestOrder([{ variantId: ids.cap.variantId, quantity: 1 }], { contact: { name: "Cora Customer", email: "cora@x.test", phone: "0711000000" } });
  assert.equal(mine.status, 201);
  const list = await t.api("GET", "/api/customer/orders", null, cust);
  assert.ok(list.body.data.some((o) => o.number === mine.body.data.number));
  const one = await t.api("GET", `/api/customer/orders/${mine.body.data.number}`, null, cust);
  assert.equal(one.status, 200);
  // somebody else's guest order stays hidden
  assert.equal((await t.api("GET", `/api/customer/orders/${ids.g1.number}`, null, cust)).status, 404);
});

test("coupons: validation, discount split, once per email, credited to the seller on delivery", async () => {
  const mk = (b) => t.api("POST", "/api/admin/coupons", b, boss);
  assert.equal((await mk({ code: "bad code!", kind: "percent", value: 10 })).status, 400);
  assert.equal((await mk({ code: "OVER", kind: "percent", value: 150 })).status, 400);
  const c = await mk({ code: "save10", kind: "percent", value: 10, minSubtotalCents: 2000, oncePerCustomer: true, description: "10% off" });
  assert.equal(c.status, 201); assert.equal(c.body.data.code, "SAVE10");
  assert.equal((await mk({ code: "SAVE10", kind: "fixed", value: 100 })).status, 409);
  assert.equal((await t.api("POST", "/api/admin/coupons", { code: "NOPE", kind: "fixed", value: 100 }, cust)).status, 403);
  await mk({ code: "OLD", kind: "fixed", value: 500, expiresAt: "2020-01-01" });

  const items = [{ variantId: ids.jacket.variantId, quantity: 1 }];
  const price = (code, email) => t.api("POST", "/api/public/cart", { items, couponCode: code, email });
  let p = await price("save10");
  assert.equal(p.body.coupon.discountCents, 500); assert.equal(p.body.totalCents, 4500);
  assert.match((await price("OLD")).body.coupon.error, /expired/);
  assert.match((await price("ZZZ")).body.coupon.error, /isn't valid/);
  p = await t.api("POST", "/api/public/cart", { items: [{ variantId: ids.cap.variantId, quantity: 1 }], couponCode: "SAVE10" });
  assert.match(p.body.coupon.error, /at least/);

  const r = await guestOrder(items, { couponCode: "save10", contact: { ...contact, email: "coupon@guest.test" } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = r.body.data;
  assert.equal(o.discountCents, 500); assert.equal(o.totalCents, 4500); assert.equal(o.couponCode, "SAVE10");
  assert.equal(o.sellerOrders[0].totalCents, 4500);
  assert.equal((await price("save10", "coupon@guest.test")).body.coupon.error, "You've already used this coupon.");
  assert.equal((await guestOrder(items, { couponCode: "SAVE10", contact: { ...contact, email: "COUPON@guest.test" } })).status, 400);
  assert.equal((await t.pool.query(`SELECT used_count FROM coupons WHERE code = 'SAVE10'`)).rows[0].used_count, 1);
  assert.equal((await t.api("DELETE", `/api/admin/coupons/${c.body.data.id}`, null, boss)).status, 409);

  // deliver: commission is on the full item price (10% of 50.00 = 5.00); the 5.00 coupon is credited back
  const part = o.sellerOrders[0];
  assert.ok((await advance(t, sam, boss, part.id)).every((s) => s === 200));
  const rows = (await t.pool.query(`SELECT kind, amount_cents FROM ledger_entries WHERE seller_order_id = $1 ORDER BY id`, [part.id])).rows;
  assert.deepEqual(rows.map((x) => [x.kind, x.amount_cents]), [["sale", 4500]]); // 50.00 less 10% commission; the coupon is RunnerMKT's cost
  ids.delivered = o;
});

test("a coupon discount is split between sellers", async () => {
  const ann = await seller("Ann Athletics", "ann@x.test");
  const shoe = await variant(ann.id, "Road Shoe", 3000, 10);
  await t.api("POST", "/api/admin/coupons", { code: "FLAT", kind: "fixed", value: 1000, oncePerCustomer: false }, boss);
  const r = await guestOrder([{ variantId: ids.jacket.variantId, quantity: 1 }, { variantId: shoe.variantId, quantity: 1 }], { couponCode: "FLAT" }); // 50.00 + 30.00
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const parts = r.body.data.sellerOrders;
  assert.equal(parts.reduce((n, p) => n + p.discountCents, 0), 1000);
  assert.equal(r.body.data.totalCents, 7000);
  assert.deepEqual(parts.map((p) => p.discountCents).sort((a, b) => a - b), [375, 625]);
});

test("reviews: only after delivery, once per product per order, shown on the product and cards", async () => {
  const o = ids.delivered;
  // not delivered yet -> refused
  const early = await guestOrder([{ variantId: ids.cap.variantId, quantity: 1 }], { contact: { ...contact, email: "early@guest.test" } });
  const e = await t.api("POST", "/api/public/track/reviews", { number: early.body.data.number, email: "early@guest.test", productId: ids.cap.productId, rating: 5 });
  assert.equal(e.status, 409);
  // wrong product (not in the order)
  assert.equal((await t.api("POST", "/api/public/track/reviews", { number: o.number, email: "coupon@guest.test", productId: ids.cap.productId, rating: 5 })).status, 409);
  assert.equal((await t.api("POST", "/api/public/track/reviews", { number: o.number, email: "coupon@guest.test", productId: ids.jacket.productId, rating: 9 })).status, 400);
  const ok = await t.api("POST", "/api/public/track/reviews", { number: o.number, email: "coupon@guest.test", productId: ids.jacket.productId, rating: 4, title: "Solid", body: "Warm and light." });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.sellerOrders[0].items[0].reviewed, true);
  assert.equal((await t.api("POST", "/api/public/track/reviews", { number: o.number, email: "coupon@guest.test", productId: ids.jacket.productId, rating: 5 })).status, 409);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /4-star review/.test(m.subject))));

  const d = (await t.api("GET", `/api/public/products/${ids.jacket.slug}`)).body.data;
  assert.equal(d.rating.count, 1); assert.equal(d.rating.avg, 4); assert.equal(d.reviews[0].author, "Gus G."); assert.equal(d.reviews[0].title, "Solid");
  const l = (await t.api("GET", "/api/public/products")).body.data.find((p) => p.slug === ids.jacket.slug);
  assert.equal(l.ratingAvg, 4); assert.equal(l.ratingCount, 1);
  assert.equal((await t.api("GET", `/api/public/products/${ids.jacket.slug}/reviews`)).body.data.length, 1);

  // seller replies; admin hides
  const mine = (await t.api("GET", "/api/vendor/reviews", null, sam)).body.data;
  assert.equal(mine.length, 1);
  assert.equal((await t.api("POST", `/api/vendor/reviews/${mine[0].id}/reply`, { reply: "Thanks Gus!" }, sam)).status, 200);
  assert.equal((await t.api("GET", `/api/public/products/${ids.jacket.slug}`)).body.data.reviews[0].reply, "Thanks Gus!");
  assert.equal((await t.api("POST", `/api/admin/reviews/${mine[0].id}/status`, { status: "hidden" }, boss)).status, 200);
  assert.equal((await t.api("GET", `/api/public/products/${ids.jacket.slug}`)).body.data.rating.count, 0);
});

test("returns: request, approve, receive (restock), refund (commission goes back); window and quantity rules", async () => {
  const o = ids.delivered, email = "coupon@guest.test";
  const item = (await t.api("POST", "/api/public/track", { number: o.number, email })).body.data.sellerOrders[0];
  const so = item.id, oi = item.items[0].id;
  assert.equal(item.canReturn, true);
  const req = (b) => t.api("POST", "/api/public/track/returns", { number: o.number, email, sellerOrderId: so, ...b });
  assert.equal((await req({ reason: "damaged", items: [] })).status, 400);
  assert.equal((await req({ reason: "damaged", items: [{ orderItemId: oi, quantity: 2 }] })).status, 409);
  const made = await req({ reason: "damaged", details: "Zip broke", items: [{ orderItemId: oi, quantity: 1 }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.data.sellerOrders[0].returns[0].status, "requested");
  assert.equal((await req({ reason: "damaged", items: [{ orderItemId: oi, quantity: 1 }] })).status, 409); // already returned
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /Return requested/.test(m.subject))));

  const list = (await t.api("GET", "/api/vendor/returns", null, sam)).body.data;
  assert.equal(list.length, 1); const rid = list[0].id;
  const go = (b, tok = sam) => t.api("POST", `/api/${tok === boss ? "admin" : "vendor"}/returns/${rid}/transition`, b, tok);
  assert.equal((await go({ action: "refund" })).status, 409);            // wrong order of steps
  assert.equal((await t.api("POST", `/api/vendor/returns/${rid}/transition`, { action: "approve" }, cust)).status, 403);
  const before = await stockOf(ids.jacket.variantId);
  assert.equal((await go({ action: "approve", note: "Send it back" })).status, 200);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes(email) && /return was approved/.test(m.subject))));
  assert.equal((await go({ action: "receive" })).status, 200);
  assert.equal(await stockOf(ids.jacket.variantId), before + 1);
  const refused = await go({ action: "refund" }); // RunnerMKT holds the customer's money, so only the team refunds
  assert.equal(refused.status, 403); assert.equal(refused.body.code, "admin_refund");
  assert.equal((await go({ action: "refund" }, boss)).status, 200);
  const rows = (await t.pool.query(`SELECT kind, amount_cents FROM ledger_entries WHERE seller_order_id = $1 AND kind = 'return'`, [so])).rows;
  assert.deepEqual(rows.map((x) => x.amount_cents), [-4500]); // the seller gives back 50.00 less the 5.00 commission RunnerMKT keeps
  assert.equal((await t.api("GET", "/api/admin/returns", null, boss)).body.data[0].status, "refunded");
});

test("returns: rejecting needs a reason, and the window can close", async () => {
  const { setTimeout: _ } = require("node:timers");
  const email = "win@guest.test";
  const r = await guestOrder([{ variantId: ids.cap.variantId, quantity: 2 }], { contact: { ...contact, email } });
  const part = r.body.data.sellerOrders[0];
  await advance(t, sam, boss, part.id);
  const oi = (await t.api("POST", "/api/public/track", { number: r.body.data.number, email })).body.data.sellerOrders[0].items[0].id;
  const made = await t.api("POST", "/api/public/track/returns", { number: r.body.data.number, email, sellerOrderId: part.id, reason: "changed_mind", items: [{ orderItemId: oi, quantity: 1 }] });
  const rid = made.body.data.sellerOrders[0].returns[0].id;
  assert.equal((await t.api("POST", `/api/vendor/returns/${rid}/transition`, { action: "reject" }, sam)).status, 400);
  assert.equal((await t.api("POST", `/api/vendor/returns/${rid}/transition`, { action: "reject", note: "Worn item" }, sam)).status, 200);
  // a rejected return frees the items to be requested again
  assert.equal((await t.api("POST", "/api/public/track/returns", { number: r.body.data.number, email, sellerOrderId: part.id, reason: "other", items: [{ orderItemId: oi, quantity: 2 }] })).status, 201);
  // close the window
  await t.pool.query(`UPDATE seller_orders SET delivered_at = now() - interval '30 days' WHERE id = $1`, [part.id]);
  const late = await t.api("POST", "/api/public/track/returns", { number: r.body.data.number, email, sellerOrderId: part.id, reason: "other", items: [{ orderItemId: oi, quantity: 1 }] });
  assert.equal(late.status, 409); assert.match(late.body.message, /return period/);
});

test("wishlist: add, list, remove, merge; public lookup of products by id", async () => {
  const pid = ids.jacket.productId;
  assert.equal((await t.api("GET", "/api/customer/wishlist")).status, 401);
  assert.equal((await t.api("PUT", `/api/customer/wishlist/${pid}`, null, cust)).status, 200);
  assert.deepEqual((await t.api("GET", "/api/customer/wishlist", null, cust)).body.ids, [pid]);
  const m = await t.api("POST", "/api/customer/wishlist/merge", { ids: [ids.cap.productId, pid] }, cust);
  assert.equal(m.body.ids.length, 2);
  assert.equal((await t.api("DELETE", `/api/customer/wishlist/${pid}`, null, cust)).status, 200);
  assert.deepEqual((await t.api("GET", "/api/customer/wishlist", null, cust)).body.ids, [ids.cap.productId]);
  const l = await t.api("GET", `/api/public/products?ids=${ids.cap.productId},${pid},junk`);
  assert.equal(l.body.data.length, 2);
});
