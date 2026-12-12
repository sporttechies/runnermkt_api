const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { wrap, uuid, int } = require("./util");
const { orderOut, loadSellerOrders } = require("../orders/shared");
const { applyAction, transitionBody } = require("../orders/fulfil");
const notify = require("../../shared/mail/notify");

const list = wrap(async (req, res) => {
  const where = ["true"], vals = [];
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { vals.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`(o.number ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length} OR o.contact_email ILIKE $${vals.length})`); }
  if (["pending", "confirmed", "received", "packed", "out_for_delivery", "delivered", "cancelled"].includes(req.query.status)) { vals.push(req.query.status); where.push(`EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status = $${vals.length})`); }
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const total = (await query(`SELECT count(*)::int AS n FROM orders o WHERE ${where.join(" AND ")}`, vals)).rows[0].n;
  const { rows } = await query(
    `SELECT o.*, (SELECT json_agg(json_build_object('seller', s.name, 'status', so.status) ORDER BY so.created_at) FROM seller_orders so JOIN sellers s ON s.id = so.seller_id WHERE so.order_id = o.id) AS parts
       FROM orders o WHERE ${where.join(" AND ")} ORDER BY o.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, vals);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map((o) => ({
    id: o.id, number: o.number, createdAt: o.created_at, totalCents: o.total_cents, currency: o.currency, customerName: o.contact_name, customerEmail: o.contact_email, deliveryPoint: o.delivery_point_name, paymentMethod: o.payment_method, paymentStatus: o.payment_status, parts: o.parts || [],
  })) });
});

const get = wrap(async (req, res) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  res.json({ data: { ...orderOut(o, (await loadSellerOrders([o.id], { internal: true })).get(o.id) || []), ...(await require("./payments.controller").orderPayments(o)) } });
});

/** The team can cancel a seller's part of an order any time before it is delivered (a seller who disappeared, a complaint...). */
const cancel = wrap(async (req, res) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  const b = transitionBody.parse({ action: "cancel", reason: req.body?.reason });
  const soId = uuid(req.params.sellerOrderId);
  if (!(await query(`SELECT 1 FROM seller_orders WHERE id = $1 AND order_id = $2`, [soId, o.id])).rowCount) throw new HttpError(404, "Order not found");
  const done = await applyAction({ sellerOrderId: soId, scope: null, action: "cancel", who: "admin", actorId: req.user.id, body: b });
  const { order, sellerOrders } = await full(o.id);
  notify.orderCancelled(order, sellerOrders.find((s) => s.id === done.sellerOrderId), "admin");
  res.json({ data: order });
});

const ADMIN_ACTIONS = ["receive", "pack", "dispatch", "deliver"];
/** The order as the admin screen needs it: parts, payments, invoice and refunds due. */
const full = async (id) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [id])).rows[0];
  const sellerOrders = (await loadSellerOrders([o.id], { internal: true })).get(o.id) || [];
  return { order: { ...orderOut(o, sellerOrders), ...(await require("./payments.controller").orderPayments(o)) }, sellerOrders };
};
const reply = (o) => full(o.id);

/** Moves one seller's part along: received at RunnerMKT, packed, out for delivery (or ready for pickup), delivered. */
const step = wrap(async (req, res) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  const b = transitionBody.parse(req.body);
  if (!ADMIN_ACTIONS.includes(b.action)) throw new HttpError(400, "Unknown action");
  const soId = uuid(req.params.sellerOrderId);
  if (!(await query(`SELECT 1 FROM seller_orders WHERE id = $1 AND order_id = $2`, [soId, o.id])).rowCount) throw new HttpError(404, "Order not found");
  await applyAction({ sellerOrderId: soId, scope: null, action: b.action, who: "admin", actorId: req.user.id, body: b });
  const { order, sellerOrders } = await reply(o);
  notify.orderStatusChanged(order, sellerOrders.find((s) => s.id === soId), sellerOrders.find((s) => s.id === soId).status);
  res.json({ data: order });
});

/** Applies the same step to every part of the order that is ready for it (parts at other steps are left alone). */
const stepAll = wrap(async (req, res) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  const b = transitionBody.parse(req.body);
  if (!ADMIN_ACTIONS.includes(b.action)) throw new HttpError(400, "Unknown action");
  const FROM = { receive: "confirmed", pack: "received", dispatch: "packed", deliver: "out_for_delivery" }[b.action];
  const parts = (await query(`SELECT id FROM seller_orders WHERE order_id = $1 AND status = $2 ORDER BY created_at`, [o.id, FROM])).rows;
  if (parts.length === 0) throw new HttpError(409, "No part of this order is ready for that step.", "bad_transition");
  for (const p of parts) await applyAction({ sellerOrderId: p.id, scope: null, action: b.action, who: "admin", actorId: req.user.id, body: b });
  const { order, sellerOrders } = await reply(o);
  const first = sellerOrders.find((s) => s.id === parts[0].id);
  notify.orderStatusChanged(order, first, first.status);
  res.json({ data: order });
});

module.exports = { list, get, cancel, step, stepAll };
