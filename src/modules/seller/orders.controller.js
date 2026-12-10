// A seller sees only their own part of each order, with what they need to deliver it.
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { wrap, uuid, int } = require("../admin/util");
const { itemOut } = require("../orders/shared");

const STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled"];

const head = (r) => ({
  id: r.id, number: r.number, status: r.status, createdAt: r.created_at, totalCents: r.total_cents, subtotalCents: r.subtotal_cents, shippingCents: r.shipping_cents,
  currency: r.currency, itemCount: r.item_count, customerName: r.contact_name,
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
    `SELECT so.*, o.number, o.currency, o.contact_name, (SELECT COALESCE(sum(quantity),0)::int FROM order_items i WHERE i.seller_order_id = so.id) AS item_count
       ${base} ORDER BY so.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, vals);
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map(head) });
});

const get = wrap(async (req, res) => {
  const r = (await query(`SELECT so.*, o.number, o.currency, o.payment_method, o.note, o.contact_name, o.contact_phone, o.contact_email, o.ship_recipient, o.ship_phone, o.ship_line1, o.ship_line2, o.ship_city, o.ship_region, o.ship_postal_code, o.ship_country,
      (SELECT COALESCE(sum(quantity),0)::int FROM order_items i WHERE i.seller_order_id = so.id) AS item_count
      FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1 AND so.seller_id = $2`, [uuid(req.params.id), req.seller.id])).rows[0];
  if (!r) throw new HttpError(404, "Order not found");
  const items = (await query(`SELECT * FROM order_items WHERE seller_order_id = $1 ORDER BY product_name, variant_label`, [r.id])).rows;
  res.json({ data: {
    ...head(r), paymentMethod: r.payment_method, note: r.note, cancelledBy: r.cancelled_by, cancelReason: r.cancel_reason,
    customer: { name: r.contact_name, phone: r.contact_phone, email: r.contact_email },
    shipTo: { recipient: r.ship_recipient, phone: r.ship_phone, line1: r.ship_line1, line2: r.ship_line2, city: r.ship_city, region: r.ship_region, postalCode: r.ship_postal_code, country: r.ship_country },
    items: items.map(itemOut),
  } });
});

module.exports = { list, get };
