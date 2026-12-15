// Taking money for orders: which methods are open, starting M-Pesa / Paystack payments, marking orders paid,
// invoices, refunds, and cancelling orders that are never paid.
const crypto = require("crypto");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const settings = require("../../shared/settings");
const notify = require("../../shared/mail/notify");
const mpesa = require("../../shared/payments/mpesa");
const paystack = require("../../shared/payments/paystack");
const { withTx, restock, event } = require("../orders/fulfil");

const METHODS = {
  cod: { label: "Pay on delivery", description: "Pay in cash or M-Pesa to the RunnerMKT rider when your order arrives." },
  mpesa: { label: "M-Pesa", description: "We send a payment prompt to your phone. Enter your M-Pesa PIN to pay." },
  paystack: { label: "Card or mobile money (Paystack)", description: "Pay securely on Paystack with your card, M-Pesa or bank." },
  invoice: { label: "Invoice (bank, paybill or till)", description: "We issue an invoice with our payment details. Your order is processed once we receive the payment." },
};
const isPrepaid = (method) => method !== "cod";
const providerReady = { cod: () => true, invoice: () => true, mpesa: () => mpesa.configured(), paystack: () => paystack.configured() };

/** Methods the store can offer right now: switched on in the admin and (for M-Pesa/Paystack) configured on the server. */
async function availableMethods() {
  const cfg = await settings.get("payments");
  return Object.keys(METHODS).filter((m) => cfg.methods[m] && providerReady[m]()).map((id) => ({ id, ...METHODS[id] }));
}
async function assertMethod(method) {
  if (!METHODS[method] || !(await availableMethods()).some((m) => m.id === method)) throw new HttpError(400, "That way of paying isn't available right now. Please choose another.", "method_unavailable");
}

/** What is still to be paid: the parts of the order that were not cancelled. */
async function amountDue(db, orderId) {
  return (await split(db, orderId)).liveCents;
}

/**
 * What the customer owes for the parts still alive and what belongs to cancelled parts.
 * The delivery fee is for the whole parcel: it stays while any part is alive and is refundable once every part is cancelled.
 */
async function split(db, orderId) {
  const r = (await db.query(
    `SELECT COALESCE(sum(so.total_cents) FILTER (WHERE so.status <> 'cancelled'), 0)::bigint AS live, COALESCE(sum(so.total_cents) FILTER (WHERE so.status = 'cancelled'), 0)::bigint AS dead,
            count(*) FILTER (WHERE so.status <> 'cancelled')::int AS n_live, o.shipping_cents
       FROM orders o LEFT JOIN seller_orders so ON so.order_id = o.id WHERE o.id = $1 GROUP BY o.id`, [orderId])).rows[0];
  if (!r) return { liveCents: 0, cancelledCents: 0 };
  return { liveCents: Number(r.live) + (r.n_live > 0 ? r.shipping_cents : 0), cancelledCents: Number(r.dead) + (r.n_live === 0 ? r.shipping_cents : 0) };
}

async function createInvoice(db, orderId) {
  const days = (await settings.get("payments")).invoiceDueDays;
  const n = (await db.query(`SELECT nextval('invoice_number_seq') AS n`)).rows[0].n;
  await db.query(`INSERT INTO invoices (order_id, number, due_at) VALUES ($1, $2, now() + ($3 || ' days')::interval)`, [orderId, `INV-${n}`, String(days)]);
}

/** The invoice for an order with the payment details to show on it (null when the order has none). */
async function loadInvoice(order) {
  const inv = (await query(`SELECT * FROM invoices WHERE order_id = $1`, [order.id])).rows[0];
  if (!inv) return null;
  const cfg = await settings.get("payments");
  return {
    number: inv.number, issuedAt: inv.issued_at, dueAt: inv.due_at, status: order.payment_status === "paid" ? "paid" : "unpaid", paidAt: order.paid_at,
    customerReference: inv.customer_reference, reportedAt: inv.reported_at, claimMethod: inv.claim_method, claimAmountCents: inv.claim_amount_cents, claimPayer: inv.claim_payer, bank: cfg.bank,
    amountCents: order.payment_status === "paid" ? undefined : await amountDue({ query }, order.id), // still to pay
  };
}

/** Payment state shown to the buyer (and the latest M-Pesa/Paystack attempt). */
async function paymentView(order) {
  const last = (await query(`SELECT status, method, failure, created_at FROM payments WHERE order_id = $1 AND kind = 'charge' ORDER BY created_at DESC LIMIT 1`, [order.id])).rows[0];
  return { method: order.payment_method, status: order.payment_status, paidAt: order.paid_at, attempt: last ? { status: last.status, failure: last.failure, at: last.created_at } : null };
}

// ---------------------------------------------------------------- marking paid

/** Marks a charge as paid (safe to call twice). Returns true when this call was the one that changed it. */
async function settleCharge(paymentId, { receipt, actorId } = {}) {
  const changed = await withTx(async (db) => {
    const p = (await db.query(`UPDATE payments SET status = 'paid', paid_at = now(), failure = NULL, receipt = COALESCE($2, receipt) WHERE id = $1 AND kind = 'charge' AND status <> 'paid' RETURNING order_id`, [paymentId, receipt ?? null])).rows[0];
    if (!p) return null;
    await db.query(`UPDATE orders SET payment_status = 'paid', paid_at = COALESCE(paid_at, now()) WHERE id = $1`, [p.order_id]);
    await db.query(`UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND kind = 'charge' AND status = 'pending' AND id <> $2`, [p.order_id, paymentId]);
    return p.order_id;
  });
  if (changed) notify.paymentReceived(changed);
  return !!changed;
}
const failCharge = (paymentId, reason) => query(`UPDATE payments SET status = 'failed', failure = $2 WHERE id = $1 AND status = 'pending'`, [paymentId, String(reason || "The payment wasn't completed.").slice(0, 200)]);

async function openOrderForPayment(order, method) {
  if (order.payment_method !== method) throw new HttpError(409, "This order was placed with a different way of paying.", "wrong_method");
  if (order.payment_status === "paid") throw new HttpError(409, "This order is already paid. Thank you!", "already_paid");
  const due = await amountDue({ query }, order.id);
  if (due <= 0) throw new HttpError(409, "There is nothing to pay on this order.", "nothing_due");
  return due;
}

// ---------------------------------------------------------------- M-Pesa

async function startMpesa(order, rawPhone) {
  if (!mpesa.configured()) throw new HttpError(503, "M-Pesa isn't set up yet. Please choose another way to pay.");
  const phone = mpesa.normalisePhone(rawPhone);
  if (!phone) throw new HttpError(400, "Enter a Safaricom number like 0712 345 678.");
  const due = await openOrderForPayment(order, "mpesa");
  const amount = Math.ceil(due / 100); // whole shillings
  const push = await mpesa.stkPush({ phone, amount, reference: order.number, description: "Order" });
  await query(`UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND kind = 'charge' AND status = 'pending'`, [order.id]);
  await query(`INSERT INTO payments (order_id, method, amount_cents, phone, provider_ref) VALUES ($1,'mpesa',$2,$3,$4)`, [order.id, amount * 100, phone, push.checkoutRequestId]);
}

/** Asks Safaricom about the newest pending M-Pesa attempt (callbacks can't reach a laptop). */
async function checkMpesa(order) {
  const p = (await query(`SELECT * FROM payments WHERE order_id = $1 AND method = 'mpesa' AND kind = 'charge' AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [order.id])).rows[0];
  if (!p || !mpesa.configured()) return;
  if (Date.now() - new Date(p.created_at).getTime() < 8000) return; // give the customer time to type the PIN
  const r = await mpesa.query(p.provider_ref);
  if (r.state === "paid") await settleCharge(p.id);
  else if (r.state === "failed") await failCharge(p.id, r.reason);
}

/** Safaricom calls this when the customer finishes (or cancels) the prompt. */
async function mpesaCallback(body) {
  const cb = mpesa.parseCallback(body);
  if (!cb) return;
  const p = (await query(`SELECT * FROM payments WHERE provider_ref = $1 AND method = 'mpesa' AND kind = 'charge'`, [cb.checkoutRequestId])).rows[0];
  if (!p) return;
  if (!cb.ok) { await failCharge(p.id, cb.reason); return; }
  if (!(cb.amount * 100 >= p.amount_cents)) { await failCharge(p.id, `Amount received (${cb.amount}) was less than expected. Please contact us with receipt ${cb.receipt || ""}.`); return; }
  await settleCharge(p.id, { receipt: cb.receipt });
}

// ---------------------------------------------------------------- Paystack

async function startPaystack(order) {
  if (!paystack.configured()) throw new HttpError(503, "Online payment isn't set up yet. Please choose another way to pay.");
  const due = await openOrderForPayment(order, "paystack");
  const reference = `${order.number}-${crypto.randomBytes(5).toString("hex")}`;
  const back = `${(process.env.STORE_URL || "http://localhost:3100").replace(/\/$/, "")}/pay/return`;
  const r = await paystack.initialize({ email: order.contact_email, amountCents: due, currency: order.currency, reference, callbackUrl: back, metadata: { order: order.number } });
  await query(`UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND kind = 'charge' AND status = 'pending'`, [order.id]);
  await query(`INSERT INTO payments (order_id, method, amount_cents, reference) VALUES ($1,'paystack',$2,$3)`, [order.id, due, reference]);
  return { url: r.url };
}

/** The customer came back from Paystack (or the webhook fired): ask Paystack what really happened. -> { number, paid } */
async function verifyPaystack(reference) {
  const p = (await query(`SELECT p.*, o.number, o.currency FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.reference = $1 AND p.method = 'paystack'`, [String(reference || "").slice(0, 100)])).rows[0];
  if (!p) throw new HttpError(404, "We couldn't find that payment.");
  if (p.status === "paid") return { number: p.number, paid: true };
  const r = await paystack.verify(p.reference);
  if (r.state === "paid") {
    if (r.amountCents >= p.amount_cents && (!r.currency || r.currency === p.currency)) return { number: p.number, paid: await settleCharge(p.id, { receipt: r.receipt }) || true };
    await failCharge(p.id, "The amount paid didn't match the order. Please contact us.");
  } else if (r.state === "failed") await failCharge(p.id, r.reason);
  return { number: p.number, paid: false };
}

async function paystackWebhook(rawBody, signature, body) {
  if (!paystack.validSignature(rawBody, signature)) throw new HttpError(401, "Bad signature");
  if (body?.event !== "charge.success" || !body.data?.reference) return;
  const p = (await query(`SELECT * FROM payments WHERE reference = $1 AND method = 'paystack'`, [body.data.reference])).rows[0];
  if (!p || p.status === "paid") return;
  if (Number(body.data.amount) >= p.amount_cents) await settleCharge(p.id, { receipt: body.data.id ? String(body.data.id) : null });
}

// ---------------------------------------------------------------- Invoices and manual payments

/** The customer says they have paid an invoice, and gives how they paid plus the M-Pesa code / bank slip number so the team can find it.
 *  They can send it again to correct a typo, until the team confirms the payment. */
async function claimInvoice(order, input) {
  const body = typeof input === "string" ? { reference: input } : input || {};
  if (order.payment_method !== "invoice") throw new HttpError(409, "This order doesn't have an invoice.");
  if (order.payment_status === "paid") throw new HttpError(409, "This order is already paid. Thank you!");
  const method = body.method === "mpesa" || body.method === "bank" ? body.method : null;
  let ref = String(body.reference || "").trim().slice(0, 120);
  if (ref.length < 3) throw new HttpError(400, method === "mpesa" ? "Enter the M-Pesa confirmation code." : "Enter the transaction code or bank slip number.");
  if (method === "mpesa") {
    ref = ref.toUpperCase().replace(/\s+/g, "");
    if (!/^[A-Z0-9]{8,12}$/.test(ref)) throw new HttpError(400, "An M-Pesa code has 10 letters and numbers, for example SHK7XY12AB. Please check it.");
  }
  let amountCents = null;
  if (body.amount !== undefined && body.amount !== null && String(body.amount).trim() !== "") {
    const n = Number(String(body.amount).replace(/,/g, ""));
    if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) throw new HttpError(400, "Enter the amount you paid, for example 1500.");
    amountCents = Math.round(n * 100);
  }
  const payer = String(body.payer || "").trim().slice(0, 80) || null;
  await query(`UPDATE invoices SET customer_reference = $2, reported_at = now(), claim_method = $3, claim_amount_cents = $4, claim_payer = $5 WHERE order_id = $1`, [order.id, ref, method, amountCents, payer]);
  notify.invoiceClaimed(order.id);
}

/** A team member confirms that money arrived (bank transfer, paybill, till, or an online payment that never reported back). */
async function recordManualPayment(orderId, { reference, note, actorId }) {
  const order = (await query(`SELECT * FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!order) throw new HttpError(404, "Order not found");
  if (order.payment_method === "cod") throw new HttpError(409, "This is a pay-on-delivery order. You pay when it arrives.");
  if (order.payment_status === "paid") throw new HttpError(409, "This order is already marked as paid.");
  const due = await amountDue({ query }, order.id);
  if (due <= 0) throw new HttpError(409, "Every part of this order was cancelled, so there is nothing to collect.");
  await query(`UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND kind = 'charge' AND status = 'pending'`, [order.id]);
  const p = (await query(`INSERT INTO payments (order_id, method, amount_cents, receipt, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [order.id, order.payment_method === "invoice" ? "invoice" : "manual", due, [reference, note].filter(Boolean).join(" · ") || null, actorId])).rows[0];
  await settleCharge(p.id, { receipt: [reference, note].filter(Boolean).join(" · ") || null });
}

/** The team paid money back to the customer (for parts cancelled after payment). */
async function recordRefund(orderId, { amountCents, reference, note, actorId }) {
  return withTx(async (db) => {
    const o = (await db.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])).rows[0];
    if (!o) throw new HttpError(404, "Order not found");
    if (o.payment_status !== "paid") throw new HttpError(409, "This order hasn't been paid, so there is nothing to refund.");
    const cancelled = (await split(db, o.id)).cancelledCents;
    const due = cancelled - o.refunded_cents;
    if (!(amountCents > 0) || amountCents > due) throw new HttpError(400, due > 0 ? `You can refund up to ${(due / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} for the cancelled parts.` : "No refund is due: nothing was cancelled after payment.");
    await db.query(`INSERT INTO payments (order_id, kind, method, status, amount_cents, receipt, paid_at, created_by) VALUES ($1,'refund','manual','paid',$2,$3,now(),$4)`, [o.id, amountCents, [reference, note].filter(Boolean).join(" · ") || null, actorId]);
    await db.query(`UPDATE orders SET refunded_cents = refunded_cents + $2 WHERE id = $1`, [o.id, amountCents]);
    return { refundedCents: o.refunded_cents + amountCents };
  });
}

// ---------------------------------------------------------------- Orders that are never paid

/** Cancels prepaid orders whose payment didn't arrive in time and puts the stock back. */
async function expireUnpaid() {
  const mins = Number(process.env.PAYMENT_WINDOW_MINUTES) || 60;
  const { rows } = await query(
    `SELECT o.id FROM orders o LEFT JOIN invoices i ON i.order_id = o.id
      WHERE o.payment_method <> 'cod' AND o.payment_status = 'unpaid'
        AND ((o.payment_method = 'invoice' AND i.due_at < now()) OR (o.payment_method IN ('mpesa','paystack') AND o.created_at < now() - ($1 || ' minutes')::interval))
        AND EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status = 'pending')`, [String(mins)]);
  const done = [];
  for (const { id } of rows) {
    await withTx(async (db) => {
      const o = (await db.query(`SELECT * FROM orders WHERE id = $1 AND payment_status = 'unpaid' FOR UPDATE`, [id])).rows[0];
      if (!o) return;
      const parts = (await db.query(`SELECT id FROM seller_orders WHERE order_id = $1 AND status = 'pending' FOR UPDATE`, [id])).rows;
      for (const so of parts) {
        await restock(db, so.id, o.number, null);
        await db.query(`UPDATE seller_orders SET status = 'cancelled', cancelled_by = 'system', cancel_reason = 'Payment was not received in time', cancelled_at = now(), updated_at = now() WHERE id = $1`, [so.id]);
        await event(db, so.id, "cancelled", "system", "Payment was not received in time");
      }
      await db.query(`UPDATE payments SET status = 'cancelled' WHERE order_id = $1 AND status = 'pending'`, [id]);
    });
    done.push(id);
    notify.orderExpired(id);
  }
  return done;
}

module.exports = {
  METHODS, isPrepaid, availableMethods, assertMethod, amountDue, split, createInvoice, loadInvoice, paymentView,
  settleCharge, startMpesa, checkMpesa, mpesaCallback, startPaystack, verifyPaystack, paystackWebhook, claimInvoice, recordManualPayment, recordRefund, expireUnpaid,
};
