const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { wrap, uuid, int } = require("./util");
const { orderOut, loadSellerOrders } = require("../orders/shared");

const list = wrap(async (req, res) => {
  const where = ["true"], vals = [];
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { vals.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`(o.number ILIKE $${vals.length} OR o.contact_name ILIKE $${vals.length} OR o.contact_email ILIKE $${vals.length})`); }
  if (["pending", "confirmed", "shipped", "delivered", "cancelled"].includes(req.query.status)) { vals.push(req.query.status); where.push(`EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status = $${vals.length})`); }
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const total = (await query(`SELECT count(*)::int AS n FROM orders o WHERE ${where.join(" AND ")}`, vals)).rows[0].n;
  const { rows } = await query(
    `SELECT o.*, (SELECT json_agg(json_build_object('seller', s.name, 'status', so.status) ORDER BY so.created_at) FROM seller_orders so JOIN sellers s ON s.id = so.seller_id WHERE so.order_id = o.id) AS parts
       FROM orders o WHERE ${where.join(" AND ")} ORDER BY o.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, vals);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map((o) => ({
    id: o.id, number: o.number, createdAt: o.created_at, totalCents: o.total_cents, currency: o.currency, customerName: o.contact_name, customerEmail: o.contact_email, parts: o.parts || [],
  })) });
});

const get = wrap(async (req, res) => {
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  res.json({ data: orderOut(o, (await loadSellerOrders([o.id])).get(o.id) || []) });
});

module.exports = { list, get };
