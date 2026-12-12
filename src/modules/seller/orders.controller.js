// A seller sees only their own part of each order, with what they need to deliver it.
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { wrap, uuid, int } = require("../admin/util");
const { itemOut, eventOut, orderOut, loadSellerOrders } = require("../orders/shared");
const { applyAction, transitionBody } = require("../orders/fulfil");
const notify = require("../../shared/mail/notify");

const STATUSES = ["pending", "confirmed", "received", "packed", "out_for_delivery", "delivered", "cancelled"];

const head = (r) => ({
  id: r.id, number: r.number, status: r.status, createdAt: r.created_at, totalCents: r.total_cents, subtotalCents: r.subtotal_cents, shippingCents: r.shipping_cents,
  currency: r.currency, itemCount: r.item_count, customerName: String(r.contact_name || "").split(" ")[0], paymentMethod: r.payment_method, paymentStatus: r.payment_status,
});

const list = wrap(async (req, res) => {
  const where = ["so.seller_id = $1"], vals = [req.seller.id];
  if (STATUSES.includes(req.query.status)) { vals.push(req.query.status); where.push(`so.status = $${vals.length}`); }
  const q = String(req.query.q || "").trim().slice(0, 60);
  if (q) { vals.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`(o.number ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length})`); }
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const base = `FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE ${where.join(" AND ")}`;
  const total = (await query(`SELECT count(*)::int AS n ${base}`, vals)).rows[0].n;
  const { rows } = await query(
    `SELECT so.*, o.number, o.currency, o.contact_name, o.payment_method, o.payment_status, (SELECT COALESCE(sum(quantity),0)::int FROM order_items i WHERE i.seller_order_id = so.id) AS item_count
       ${base} ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, vals);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map(head) });
});

const get = wrap(async (req, res) => {
  const r = (await query(`SELECT so.*, o.number, o.currency, o.payment_method, o.payment_status, o.coupon_code, o.note, o.contact_name, o.contact_phone, o.contact_email, o.ship_recipient, o.ship_phone, o.ship_line1, o.ship_line2, o.ship_city, o.ship_region, o.ship_postal_code, o.ship_country,
      (SELECT COALESCE(sum(quantity),0)::int FROM order_items i WHERE i.seller_order_id = so.id) AS item_count
      FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1 AND so.seller_id = $2`, [uuid(req.params.id), req.seller.id])).rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  const items = (await query(`SELECT * FROM order_items WHERE seller_order_id = $1 ORDER BY product_name, variant_label`, [r.id])).rows;
  const events = (await query(`SELECT * FROM order_events WHERE seller_order_id = $1 ORDER BY id`, [r.id])).rows;
  res.json({ data: { ...detail(r, items, events), dropOff: await dropOff() } });
});

/** Where sellers bring confirmed items: the RunnerMKT pickup station. */
async function dropOff() {
  const p = (await query(`SELECT name, description FROM delivery_points WHERE type = 'pickup' AND active ORDER BY sort_order LIMIT 1`)).rows[0];
  return p ? { name: p.name, description: p.description } : null;
}

const detail = (r, items, events) => ({
    ...head(r), discountCents: r.discount_cents || 0, couponCode: r.coupon_code, paymentMethod: r.payment_method, note: r.note, cancelledBy: r.cancelled_by, cancelReason: r.cancel_reason,
    // RunnerMKT delivers, so sellers don't see who the customer is or where they live.
    items: items.map(itemOut), timeline: events.map(eventOut),
    confirmedAt: r.confirmed_at, receivedAt: r.received_at, deliveredAt: r.delivered_at,
    commissionBps: r.commission_bps, commissionCents: r.commission_cents,
});

const FULL = `SELECT so.*, o.number, o.currency, o.payment_method, o.note, o.contact_name, o.contact_phone, o.contact_email, o.ship_recipient, o.ship_phone, o.ship_line1, o.ship_line2, o.ship_city, o.ship_region, o.ship_postal_code, o.ship_country,
      (SELECT COALESCE(sum(quantity),0)::int FROM order_items i WHERE i.seller_order_id = so.id) AS item_count
      FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1 AND so.seller_id = $2`;

/** confirm or cancel the seller's own part of an order (RunnerMKT handles everything after the drop-off). */
const transition = wrap(async (req, res) => {
  const b = transitionBody.parse(req.body);
  if (!["confirm", "cancel"].includes(b.action)) throw new HttpError(403, "RunnerMKT receives, packs and delivers the orders. You only need to confirm and drop the items off.");
  const id = uuid(req.params.id);
  const done = await applyAction({ sellerOrderId: id, scope: req.seller.id, action: b.action, who: "seller", actorId: req.user.id, body: b });
  const r = (await query(FULL, [id, req.seller.id])).rows[0];
  const items = (await query(`SELECT * FROM order_items WHERE seller_order_id = $1 ORDER BY product_name, variant_label`, [id])).rows;
  const events = (await query(`SELECT * FROM order_events WHERE seller_order_id = $1 ORDER BY id`, [id])).rows;
  const order = (await query(`SELECT * FROM orders WHERE id = $1`, [done.orderId])).rows[0];
  const full = orderOut(order, (await loadSellerOrders([order.id])).get(order.id) || []);
  const part = full.sellerOrders.find((x) => x.id === id);
  if (b.action === "cancel") notify.orderCancelled(full, part, "seller");
  else notify.orderStatusChanged(full, part, r.status);
  res.json({ data: { ...detail(r, items, events), dropOff: await dropOff() } });
});

module.exports = { list, get, transition };
