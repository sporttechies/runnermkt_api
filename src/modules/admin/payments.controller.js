// Money coming in: payment list, confirming invoice payments by hand, refunds for cancelled parts, provider status.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");
const { wrap, uuid, int } = require("./util");
const core = require("../payments/core");
const mpesa = require("../../shared/payments/mpesa");
const paystack = require("../../shared/payments/paystack");

const out = (r) => ({
  id: r.id, kind: r.kind, method: r.method, status: r.status, amountCents: r.amount_cents, phone: r.phone, receipt: r.receipt, failure: r.failure, createdAt: r.created_at, paidAt: r.paid_at,
  orderId: r.order_id, orderNumber: r.number, currency: r.currency, customerName: r.contact_name,
});

/** Payments list. `filter=awaiting` shows unpaid prepaid orders (invoices first, with any "I have paid" note). */
const list = wrap(async (req, res) => {
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000), offset = (page - 1) * limit;
  if (req.query.filter === "awaiting") {
    const rows = (await query(
      `SELECT o.id, o.number, o.currency, o.contact_name, o.payment_method, o.created_at, i.number AS invoice_number, i.due_at, i.customer_reference, i.reported_at, i.claim_method, i.claim_amount_cents,
              ((SELECT COALESCE(sum(total_cents),0)::bigint FROM seller_orders so WHERE so.order_id = o.id AND so.status <> 'cancelled') + o.shipping_cents) AS due
         FROM orders o LEFT JOIN invoices i ON i.order_id = o.id
        WHERE o.payment_method <> 'cod' AND o.payment_status = 'unpaid' AND EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status <> 'cancelled')
        ORDER BY (i.reported_at IS NOT NULL) DESC, o.created_at DESC LIMIT ${limit} OFFSET ${offset}`)).rows;
    return res.json({ data: rows.map((o) => ({ orderId: o.id, orderNumber: o.number, currency: o.currency, customerName: o.contact_name, method: o.payment_method, createdAt: o.created_at, invoiceNumber: o.invoice_number, dueAt: o.due_at, customerReference: o.customer_reference, reportedAt: o.reported_at, claimMethod: o.claim_method, claimAmountCents: o.claim_amount_cents, dueCents: Number(o.due) })), total: rows.length, page, pages: 1 });
  }
  const total = (await query(`SELECT count(*)::int AS n FROM payments`)).rows[0].n;
  const rows = (await query(`SELECT p.*, o.number, o.currency, o.contact_name FROM payments p JOIN orders o ON o.id = p.order_id ORDER BY p.created_at DESC LIMIT ${limit} OFFSET ${offset}`)).rows;
  res.json({ data: rows.map(out), total, page, pages: Math.max(1, Math.ceil(total / limit)) });
});

const status = wrap(async (_req, res) => res.json({
  mpesa: { configured: mpesa.configured(), callbackUrl: process.env.MPESA_CALLBACK_BASE_URL ? mpesa.callbackUrl().replace(/\/callback\/.*/, "/callback/…") : null, environment: process.env.MPESA_ENV === "production" ? "live" : "sandbox" },
  paystack: { configured: paystack.configured(), webhookUrl: `${(process.env.API_PUBLIC_URL || "https://YOUR-API-ADDRESS").replace(/\/$/, "")}/api/public/payments/paystack/webhook` },
}));

const markBody = z.object({ reference: opt(120), note: opt(200) });
const markPaid = wrap(async (req, res) => {
  const b = markBody.parse(req.body || {});
  await core.recordManualPayment(uuid(req.params.id), { reference: b.reference, note: b.note, actorId: req.user.id });
  res.json({ ok: true });
});
const refundBody = z.object({ amountCents: z.coerce.number().int().min(1).max(1000000000), reference: opt(120), note: opt(200) });
const refund = wrap(async (req, res) => {
  const b = refundBody.parse(req.body || {});
  res.json(await core.recordRefund(uuid(req.params.id), { ...b, actorId: req.user.id }));
});

/** Payment facts for one order (used by the admin order page). */
async function orderPayments(order) {
  const [rows, invoice, parts] = await Promise.all([
    query(`SELECT p.*, $2::text AS number, $3::text AS currency, $4::text AS contact_name FROM payments p WHERE p.order_id = $1 ORDER BY p.created_at DESC`, [order.id, order.number, order.currency, order.contact_name]),
    core.loadInvoice(order),
    core.split({ query }, order.id),
  ]);
  const refundDueCents = order.payment_status === "paid" ? Math.max(0, parts.cancelledCents - order.refunded_cents) : 0;
  return { payments: rows.rows.map(out), invoice, refundDueCents, paymentDetails: (await require("../../shared/settings").get("payments")).bank };
}

module.exports = { list, status, markPaid, refund, orderPayments };
