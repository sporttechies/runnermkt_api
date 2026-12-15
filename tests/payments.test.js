const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const crypto = require("crypto");

// Fake Safaricom and Paystack, so nothing real is called.
const fake = { mpesaPushes: [], mpesaQuery: { ResultCode: undefined }, paystackVerify: { status: "success", amount: 0, currency: "KES", id: 777 } };
const mk = (handler) => new Promise((r) => { const s = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { const out = handler(req, b ? JSON.parse(b) : {}); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(out)); }); }); s.listen(0, () => r(s)); });
let daraja, pays;
process.env.MPESA_CONSUMER_KEY = "k"; process.env.MPESA_CONSUMER_SECRET = "s"; process.env.MPESA_SHORTCODE = "174379"; process.env.MPESA_PASSKEY = "pk";
process.env.MPESA_CALLBACK_BASE_URL = "https://api.example.test"; process.env.MPESA_CALLBACK_SECRET = "cbsecret123"; process.env.PAYSTACK_SECRET_KEY = "sk_test_x";

const { start, waitFor, advance, pickupPoint } = require("./helpers");
const { rateLimit } = require("../src/shared/middleware/rate-limit");
const PASS = "correct-horse-1";
let t, boss, sam;
const ids = {};

async function seller(name, email) {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name, password: PASS, type: "vendor", verified: true });
  const id = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,$2,$3,$3,$4,'approved',1000) RETURNING id`, [a.id, name.toLowerCase().replace(/\W+/g, "-"), name, email])).rows[0].id;
  return { id };
}
async function variant(sellerId, name, price, stock) {
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, status, published_at) VALUES ($1,$2,$3,'published', now()) RETURNING id`, [sellerId, name.toLowerCase().replace(/\W+/g, "-"), name])).rows[0].id;
  return (await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, stock) VALUES ($1,'M',$2,$3) RETURNING id`, [p, price, stock])).rows[0].id;
}
const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
const stockOf = async (id) => (await t.pool.query(`SELECT stock FROM product_variants WHERE id = $1`, [id])).rows[0].stock;
let n = 0;
const contact = () => ({ name: "Gus Guest", email: `gus${++n}@guest.test`, phone: "0722000000" });
const dp = {};
const order = async (method, qty = 1, c = contact()) => {
  rateLimit.resetAll();
  const r = await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.jacket, quantity: qty }], contact: c, ...dp, paymentMethod: method });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { o: r.body.data, email: c.email };
};
const track = (o, email) => t.api("POST", "/api/public/track", { number: o.number, email }).then((r) => r.body.data);
const act = (id, action) => t.api("POST", `/api/vendor/orders/${id}/transition`, { action }, sam);
const ledger = async (soId) => (await t.pool.query(`SELECT kind, amount_cents FROM ledger_entries WHERE seller_order_id = $1 ORDER BY id`, [soId])).rows.map((r) => [r.kind, r.amount_cents]);
const mpesaBody = (id, ok, amount = 50, receipt = "QGH1234") => ({ Body: { stkCallback: { MerchantRequestID: "m1", CheckoutRequestID: id, ResultCode: ok ? 0 : 1032, ResultDesc: ok ? "Success" : "Request cancelled by user", ...(ok ? { CallbackMetadata: { Item: [{ Name: "Amount", Value: amount }, { Name: "MpesaReceiptNumber", Value: receipt }, { Name: "PhoneNumber", Value: 254712345678 }] } } : {}) } } });

test.before(async () => {
  daraja = await mk((req, body) => {
    if (req.url.startsWith("/oauth")) return { access_token: "tok" };
    if (req.url.includes("stkpushquery")) return fake.mpesaQuery;
    fake.mpesaPushes.push(body);
    return { ResponseCode: "0", MerchantRequestID: "m" + fake.mpesaPushes.length, CheckoutRequestID: "ws_CO_" + fake.mpesaPushes.length };
  });
  pays = await mk((req) => {
    if (req.url.includes("initialize")) return { status: true, data: { authorization_url: "https://checkout.paystack.test/abc", reference: "x" } };
    return { status: true, data: fake.paystackVerify };
  });
  process.env.MPESA_BASE_URL = `http://127.0.0.1:${daraja.address().port}`;
  process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${pays.address().port}`;
  t = await start();
  dp.deliveryPointId = await pickupPoint(t);
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  ids.sam = await seller("Sam Sports", "sam@x.test");
  ids.jacket = await variant(ids.sam.id, "Trail Jacket", 5000, 50);
  boss = await login("boss@x.test", "staff"); sam = await login("sam@x.test", "vendor");
});
test.after(async () => { await t.stop(); daraja.close(); pays.close(); });

test("only switched-on, configured ways to pay are offered and accepted", async () => {
  let m = await t.api("GET", "/api/public/payment-methods");
  assert.deepEqual(m.body.data.map((x) => x.id), ["cod"]);
  rateLimit.resetAll();
  const refused = await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.jacket, quantity: 1 }], contact: contact(), ...dp, paymentMethod: "invoice" });
  assert.equal(refused.status, 400); assert.equal(refused.body.code, "method_unavailable");
  const bad = await t.api("PUT", "/api/admin/settings/payments", { methods: { cod: false, mpesa: false, paystack: false, invoice: false }, invoiceDueDays: 3, bank: {} }, boss);
  assert.equal(bad.status, 400); // at least one method must stay on
  const bank = { bankName: "KCB", accountName: "RunnerMKT Ltd", accountNumber: "1234567890", branch: "Westlands", swift: "", paybill: "522522", paybillAccount: "RUNNER", till: "", instructions: "Use the order number as the reference." };
  const ok = await t.api("PUT", "/api/admin/settings/payments", { methods: { cod: true, mpesa: true, paystack: true, invoice: true }, invoiceDueDays: 2, bank }, boss);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  require("../src/shared/settings").clearCache();
  m = await t.api("GET", "/api/public/payment-methods");
  assert.deepEqual(m.body.data.map((x) => x.id), ["cod", "mpesa", "paystack", "invoice"]);
  assert.equal((await t.api("GET", "/api/admin/payments/status", null, boss)).body.mpesa.configured, true);
});

test("invoice: issued with the bank details, seller can't confirm until the team marks it paid, then the seller is owed the sale less commission", async () => {
  const { o, email } = await order("invoice", 2); // 100.00 + 0 delivery
  assert.equal(o.paymentMethod, "invoice"); assert.equal(o.paymentStatus, "unpaid");
  const v = await track(o, email);
  assert.match(v.invoice.number, /^INV-\d+$/); assert.equal(v.invoice.bank.accountNumber, "1234567890"); assert.equal(v.invoice.status, "unpaid");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes(email) && /1234567890/.test(m.text + m.html) && /522522/.test(m.html) && /INV-/.test(m.html))));
  const so = o.sellerOrders[0].id;
  const blocked = await act(so, "confirm");
  assert.equal(blocked.status, 409); assert.equal(blocked.body.code, "awaiting_payment");

  assert.equal((await t.api("POST", "/api/public/track/invoice-claim", { number: o.number, email, reference: "x" })).status, 400);
  assert.equal((await t.api("POST", "/api/public/track/invoice-claim", { number: o.number, email: "no@x.test", reference: "BANK-1" })).status, 404);
  const claim = await t.api("POST", "/api/public/track/invoice-claim", { number: o.number, email, reference: "BANK-SLIP-77" });
  assert.equal(claim.status, 200); assert.equal(claim.body.data.invoice.customerReference, "BANK-SLIP-77");
  assert.ok(await waitFor(() => t.outbox.some((m) => /says order/.test(m.subject) && /BANK-SLIP-77/.test(m.text))));
  const aw = (await t.api("GET", "/api/admin/payments?filter=awaiting", null, boss)).body.data.find((x) => x.orderNumber === o.number);
  assert.equal(aw.customerReference, "BANK-SLIP-77"); assert.equal(aw.dueCents, 10000);

  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/payment`, { reference: "BANK-SLIP-77" }, sam)).status, 403);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/payment`, { reference: "BANK-SLIP-77", note: "KCB statement" }, boss)).status, 200);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/payment`, {}, boss)).status, 409); // already paid
  assert.equal((await track(o, email)).paymentStatus, "paid");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes(email) && /Payment received/.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /is paid/.test(m.subject))));

  assert.ok((await advance(t, sam, boss, so)).every((x) => x === 200));
  assert.deepEqual(await ledger(so), [["sale", 9000]]); // 100.00 less 10% commission, nothing owed back by the seller
  ids.paidInvoice = { o, email };
});

test("M-Pesa: prompt sent, callback marks the order paid once, bad callbacks are ignored", async () => {
  const { o, email } = await order("mpesa"); // 50.00
  const so = o.sellerOrders[0].id;
  const push = (phone) => t.api("POST", "/api/public/track/pay/mpesa", { number: o.number, email, phone });
  assert.equal((await push("12345")).status, 400);
  const sent = await push("0712 345 678");
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const req = fake.mpesaPushes.at(-1);
  assert.equal(req.Amount, 50); assert.equal(req.PhoneNumber, "254712345678"); assert.equal(req.AccountReference, o.number); assert.equal(req.CallBackURL, "https://api.example.test/api/public/payments/mpesa/callback/cbsecret123");
  assert.equal(sent.body.data.payment.attempt.status, "pending");
  assert.equal((await act(so, "confirm")).status, 409);

  assert.equal((await t.api("POST", "/api/public/payments/mpesa/callback/wrong", mpesaBody("ws_CO_1", true))).status, 404);
  const short = await t.api("POST", "/api/public/payments/mpesa/callback/cbsecret123", mpesaBody(`ws_CO_${fake.mpesaPushes.length}`, true, 10)); // too little paid
  assert.equal(short.status, 200);
  assert.equal((await track(o, email)).paymentStatus, "unpaid");
  assert.equal((await track(o, email)).payment.attempt.status, "failed");
  // try again, the customer pays in full
  await push("0712345678");
  const id = `ws_CO_${fake.mpesaPushes.length}`;
  assert.equal((await t.api("POST", "/api/public/payments/mpesa/callback/cbsecret123", mpesaBody(id, true, 50, "QGH9999"))).status, 200);
  assert.equal((await t.api("POST", "/api/public/payments/mpesa/callback/cbsecret123", mpesaBody(id, true, 50, "QGH9999"))).status, 200); // replay
  assert.equal((await track(o, email)).paymentStatus, "paid");
  assert.equal((await t.pool.query(`SELECT count(*)::int AS n FROM payments WHERE order_id = $1 AND status = 'paid'`, [o.id])).rows[0].n, 1);
  assert.equal((await t.pool.query(`SELECT receipt FROM payments WHERE order_id = $1 AND status = 'paid'`, [o.id])).rows[0].receipt, "QGH9999");
  assert.equal((await push("0712345678")).status, 409); // already paid
  assert.equal((await act(so, "confirm")).status, 200);
});

test("M-Pesa: when the callback never arrives, checking with Safaricom settles it", async () => {
  const { o, email } = await order("mpesa");
  await t.api("POST", "/api/public/track/pay/mpesa", { number: o.number, email, phone: "0712345678" });
  const check = () => t.api("POST", "/api/public/track/pay/check", { number: o.number, email });
  await t.pool.query(`UPDATE payments SET created_at = now() - interval '1 minute' WHERE order_id = $1`, [o.id]);
  fake.mpesaQuery = {}; // still being processed
  assert.equal((await check()).body.data.paymentStatus, "unpaid");
  fake.mpesaQuery = { ResultCode: "0" };
  assert.equal((await check()).body.data.paymentStatus, "paid");
});

test("Paystack: start, come back and verify, webhook signatures are checked", async () => {
  const { o, email } = await order("paystack"); // 50.00
  const start = await t.api("POST", "/api/public/track/pay/paystack", { number: o.number, email });
  assert.equal(start.status, 200); assert.equal(start.body.url, "https://checkout.paystack.test/abc");
  const ref = (await t.pool.query(`SELECT reference, amount_cents FROM payments WHERE order_id = $1`, [o.id])).rows[0];
  assert.match(ref.reference, new RegExp(`^${o.number}-`)); assert.equal(ref.amount_cents, 5000);
  fake.paystackVerify = { status: "abandoned" };
  assert.equal((await t.api("POST", "/api/public/payments/paystack/verify", { reference: ref.reference })).body.paid, false);
  fake.paystackVerify = { status: "success", amount: 100, currency: "KES", id: 1 }; // wrong amount
  assert.equal((await t.api("POST", "/api/public/payments/paystack/verify", { reference: ref.reference })).body.paid, false);
  assert.equal((await track(o, email)).paymentStatus, "unpaid");
  assert.equal((await t.api("POST", "/api/public/payments/paystack/verify", { reference: "nope" })).status, 404);

  // webhook: bad signature refused, good one settles
  const body = JSON.stringify({ event: "charge.success", data: { reference: ref.reference, amount: 5000, id: 4242 } });
  const post = (sig) => fetch(`${t.base}/api/public/payments/paystack/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-paystack-signature": sig }, body });
  assert.equal((await post("deadbeef")).status, 401);
  assert.equal((await post(crypto.createHmac("sha512", "sk_test_x").update(body).digest("hex"))).status, 200);
  assert.equal((await track(o, email)).paymentStatus, "paid");
  assert.equal((await t.pool.query(`SELECT receipt FROM payments WHERE order_id = $1`, [o.id])).rows[0].receipt, "4242");
});

test("unpaid prepaid orders are cancelled and restocked when time runs out", async () => {
  const core = require("../src/modules/payments/core");
  const before = await stockOf(ids.jacket);
  const a = await order("mpesa", 3), b = await order("invoice", 2), keep = await order("invoice", 1);
  assert.equal(await stockOf(ids.jacket), before - 6);
  await t.pool.query(`UPDATE orders SET created_at = now() - interval '2 hours' WHERE id = $1`, [a.o.id]);
  await t.pool.query(`UPDATE invoices SET due_at = now() - interval '1 hour' WHERE order_id = $1`, [b.o.id]);
  const done = await core.expireUnpaid();
  assert.deepEqual(done.sort(), [a.o.id, b.o.id].sort());
  assert.equal(await stockOf(ids.jacket), before - 1);
  const v = await track(a.o, a.email);
  assert.equal(v.sellerOrders[0].status, "cancelled"); assert.equal(v.sellerOrders[0].cancelledBy, "system");
  assert.equal((await track(keep.o, keep.email)).sellerOrders[0].status, "pending");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes(a.email) && /was cancelled/.test(m.subject))));
  assert.deepEqual(await core.expireUnpaid(), []); // nothing left to do
});

test("a part cancelled after payment shows a refund due; the team records the refund", async () => {
  const { o, email } = await order("invoice", 2); // 100.00
  await t.api("POST", `/api/admin/orders/${o.id}/payment`, { reference: "R1" }, boss);
  const c = await t.api("POST", "/api/public/track/cancel", { number: o.number, email, sellerOrderId: o.sellerOrders[0].id, reason: "Changed my mind" });
  assert.equal(c.status, 200);
  let d = (await t.api("GET", `/api/admin/orders/${o.id}`, null, boss)).body.data;
  assert.equal(d.refundDueCents, 10000); assert.equal(d.payments.length, 1);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/refund`, { amountCents: 20000 }, boss)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/refund`, { amountCents: 4000, reference: "MPESA-OUT-1" }, boss)).status, 200);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/refund`, { amountCents: 6000 }, boss)).status, 200);
  d = (await t.api("GET", `/api/admin/orders/${o.id}`, null, boss)).body.data;
  assert.equal(d.refundDueCents, 0); assert.equal(d.refundedCents, 10000);
  assert.equal((await t.api("POST", `/api/admin/orders/${o.id}/refund`, { amountCents: 100 }, boss)).status, 400);
});

test("returns on a paid-online order: the seller can't refund, the team does, and the seller gives back their share", async () => {
  const { o, email } = ids.paidInvoice; // delivered, 100.00 for 2 jackets, commission 10%
  const item = (await track(o, email)).sellerOrders[0].items[0];
  const made = await t.api("POST", "/api/public/track/returns", { number: o.number, email, sellerOrderId: o.sellerOrders[0].id, reason: "damaged", items: [{ orderItemId: item.id, quantity: 1 }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const rid = made.body.data.sellerOrders[0].returns[0].id;
  const go = (b, tok) => t.api("POST", tok === boss ? `/api/admin/returns/${rid}/transition` : `/api/vendor/returns/${rid}/transition`, b, tok);
  assert.equal((await go({ action: "approve" }, sam)).status, 200);
  assert.equal((await go({ action: "receive" }, sam)).status, 200);
  const no = await go({ action: "refund" }, sam);
  assert.equal(no.status, 403); assert.equal(no.body.code, "admin_refund");
  assert.equal((await go({ action: "refund" }, boss)).status, 200);
  // refund 50.00; the seller's share of that was 45.00 (50 less 10% commission)
  assert.deepEqual(await ledger(o.sellerOrders[0].id), [["sale", 9000], ["return", -4500]]);
  const refunds = (await t.pool.query(`SELECT amount_cents, receipt FROM payments WHERE order_id = $1 AND kind = 'refund'`, [o.id])).rows;
  assert.deepEqual(refunds.map((r) => r.amount_cents), [5000]);
});

test("cash on delivery: RunnerMKT collects it and owes the seller their share", async () => {
  const { o, email } = await order("cod");
  assert.equal(o.paymentMethod, "cod");
  const so = o.sellerOrders[0].id;
  assert.ok((await advance(t, sam, boss, so)).every((x) => x === 200));
  assert.deepEqual(await ledger(so), [["sale", 4500]]); // RunnerMKT collected the cash, so it owes the seller 50.00 less 10%
  assert.equal((await track(o, email)).paymentStatus, "paid"); // cash received at the door
  assert.equal((await t.api("POST", "/api/public/track/pay/mpesa", { number: o.number, email, phone: "0712345678" })).status, 409);
});

test("invoice claim: method, code, amount and payer are kept; a bad M-Pesa code is refused; the customer can correct it", async () => {
  const email = "claim@guest.test";
  const dp = { deliveryPointId: await require("./helpers").pickupPoint(t) };
  const o = (await t.api("POST", "/api/public/orders", { items: [{ variantId: ids.jacket, quantity: 1 }], contact: { name: "Cleo", email, phone: "0722000000" }, ...dp, paymentMethod: "invoice" })).body.data;
  const claim = (b) => t.api("POST", "/api/public/track/invoice-claim", { number: o.number, email, ...b });
  assert.equal((await claim({ method: "mpesa", reference: "NOPE" })).status, 400);
  assert.equal((await claim({ method: "mpesa", reference: "SHK7XY12AB", amount: "abc" })).status, 400);
  const r = await claim({ method: "mpesa", reference: "shk7xy12ab", amount: "1,500", payer: "0711000000" });
  assert.equal(r.status, 200);
  const inv = r.body.data.invoice;
  assert.equal(inv.customerReference, "SHK7XY12AB"); assert.equal(inv.claimMethod, "mpesa"); assert.equal(inv.claimAmountCents, 150000); assert.equal(inv.claimPayer, "0711000000");
  const fix = await claim({ method: "bank", reference: "BANK-SLIP-99" });
  assert.equal(fix.body.data.invoice.claimMethod, "bank"); assert.equal(fix.body.data.invoice.claimAmountCents, null);
  const row = (await t.api("GET", "/api/admin/payments?filter=awaiting", null, boss)).body.data.find((x) => x.orderNumber === o.number);
  assert.equal(row.claimMethod, "bank"); assert.equal(row.customerReference, "BANK-SLIP-99");
});
