// What a buyer can do with an order they own (signed in) or can prove they own (guest: number + email).
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const settings = require("../../shared/settings");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { z } = require("zod");
const { orderOut, loadSellerOrders } = require("./shared");
const { withTx, restock, event } = require("./fulfil");
const { loadReturns, requestReturn } = require("./returns");
const { submitReview } = require("./reviews");
const pay = require("../payments/core");

/** The order as the buyer sees it: parts, items (with "already reviewed" flags) and any returns. */
async function view(o) {
  const parts = (await loadSellerOrders([o.id])).get(o.id) || [];
  const [returns, reviewed, cfg] = await Promise.all([
    loadReturns(parts.map((p) => p.id)),
    query(`SELECT product_id FROM reviews WHERE order_id = $1`, [o.id]),
    settings.get("returns"),
  ]);
  const done = new Set(reviewed.rows.map((r) => r.product_id));
  for (const p of parts) {
    p.returns = returns.get(p.id) || [];
    p.items = p.items.map((i) => ({ ...i, reviewed: done.has(i.productId) }));
    p.canReview = p.status === "delivered";
    const until = p.deliveredAt ? new Date(p.deliveredAt).getTime() + cfg.windowDays * 86400000 : 0;
    p.returnUntil = p.status === "delivered" ? new Date(until).toISOString() : null;
    p.canReturn = p.status === "delivered" && Date.now() <= until;
  }
  const [invoice, payment] = await Promise.all([pay.loadInvoice(o), pay.paymentView(o)]);
  return { ...orderOut(o, parts), invoice, payment };
}

const cancelBody = z.object({ reason: opt(300) });
/** The buyer can cancel one seller's part of an order until that seller confirms it. */
async function cancelPart(o, sellerOrderId, input, actorId) {
  const b = cancelBody.parse(input || {});
  const role = o.customer_id ? "customer" : "guest";
  const info = await withTx(async (db) => {
    const so = (await db.query(`SELECT * FROM seller_orders WHERE id = $1 AND order_id = $2 FOR UPDATE`, [sellerOrderId, o.id])).rows[0];
    if (!so) throw new HttpError(404, "Order not found");
    if (so.status !== "pending") throw new HttpError(409, so.status === "cancelled" ? "This part of your order is already cancelled." : "The seller has already started this order, so it can't be cancelled here. Please contact the seller.", "not_cancellable");
    await restock(db, so.id, o.number, actorId);
    await db.query(`UPDATE seller_orders SET status = 'cancelled', cancelled_by = 'customer', cancel_reason = $2, cancelled_at = now(), updated_at = now() WHERE id = $1`, [so.id, b.reason ?? null]);
    await event(db, so.id, "cancelled", role, b.reason);
    return so;
  });
  const parts = (await loadSellerOrders([o.id])).get(o.id) || [];
  notify.orderCancelled(orderOut(o, parts), parts.find((s) => s.id === info.id), "customer");
  return view(o);
}

async function review(o, input) {
  const r = await submitReview(o, input);
  notify.reviewPosted(r.id);
  return view(o);
}

async function returnItems(o, sellerOrderId, input) {
  const made = await requestReturn(o, sellerOrderId, input);
  notify.returnRequested(made.returnId);
  return view(o);
}

const payMpesa = async (o, phone) => { await pay.startMpesa(o, phone); return view(o); };
const payPaystack = async (o) => ({ url: (await pay.startPaystack(o)).url });
const checkPayment = async (o) => { if (o.payment_method === "mpesa") await pay.checkMpesa(o); return view((await query(`SELECT * FROM orders WHERE id = $1`, [o.id])).rows[0]); };
const claimInvoice = async (o, ref) => { await pay.claimInvoice(o, ref); return view(o); };

module.exports = { view, cancelPart, review, returnItems, payMpesa, payPaystack, checkPayment, claimInvoice };
