// Pricing a cart and the order shapes shared by the customer, seller and admin APIs.
const { z } = require("zod");
const { query } = require("../../config/db");

const MAX_LINES = 40, MAX_QTY = 99;
const cartBody = z.object({
  items: z.array(z.object({ variantId: z.string().uuid(), quantity: z.coerce.number().int().min(1).max(MAX_QTY) })).max(MAX_LINES),
  couponCode: z.string().trim().max(40).optional().nullable(),
  paymentMethod: z.enum(["cod", "mpesa", "paystack", "invoice"]).optional(),
  deliveryPointId: z.string().uuid().optional().nullable(),
});

/** Merges duplicate options into one line. */
function mergeItems(items) {
  const map = new Map();
  for (const i of items) map.set(i.variantId, Math.min(MAX_QTY, (map.get(i.variantId) || 0) + i.quantity));
  return [...map].map(([variantId, quantity]) => ({ variantId, quantity }));
}

/** The delivery point a shopper chose (must be active). Returns null when none was chosen yet. */
async function loadPoint(id, db = { query }) {
  if (!id) return null;
  const p = (await db.query(`SELECT * FROM delivery_points WHERE id = $1 AND active`, [id])).rows[0];
  return p || null;
}
const pointOut = (p) => ({ id: p.id, name: p.name, type: p.type, feeCents: p.fee_cents, estimatedDays: p.estimated_days, description: p.description, latitude: p.latitude == null ? null : Number(p.latitude), longitude: p.longitude == null ? null : Number(p.longitude) });

/**
 * Looks up the live price and stock of every option in a cart. `db` can be a transaction client
 * (then rows are locked so stock cannot change before the order is written).
 */
async function loadLines(items, db = { query }, lock = false) {
  const merged = mergeItems(items);
  if (merged.length === 0) return [];
  const { rows } = await db.query(
    `SELECT v.id AS variant_id, v.label, v.sku, v.price_cents, v.compare_at_cents, v.stock, v.track_stock, v.low_stock_threshold, v.active,
            p.id AS product_id, p.slug, p.name, p.currency, p.status,
            s.id AS seller_id, s.slug AS seller_slug, s.name AS seller_name, s.is_verified AS seller_verified, s.status AS seller_status, s.commission_bps, s.contact_email AS seller_email, a.account_status,
            (SELECT url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS image_url
       FROM product_variants v JOIN products p ON p.id = v.product_id JOIN sellers s ON s.id = p.seller_id JOIN auth_accounts a ON a.id = s.account_id
      WHERE v.id = ANY($1::uuid[]) ORDER BY v.id ${lock ? "FOR UPDATE OF v" : ""}`,
    [merged.map((m) => m.variantId)]);
  const byId = new Map(rows.map((r) => [r.variant_id, r]));
  return merged.map((m) => {
    const r = byId.get(m.variantId);
    if (!r) return { variantId: m.variantId, quantity: m.quantity, gone: true };
    const live = r.active && r.status === "published" && r.seller_status === "approved" && r.account_status === "active";
    const max = r.track_stock ? r.stock : MAX_QTY;
    return {
      variantId: r.variant_id, productId: r.product_id, slug: r.slug, name: r.name, label: r.label, sku: r.sku, imageUrl: r.image_url, currency: r.currency,
      priceCents: r.price_cents, compareAtCents: r.compare_at_cents > r.price_cents ? r.compare_at_cents : null,
      seller: { id: r.seller_id, slug: r.seller_slug, name: r.seller_name, verified: !!r.seller_verified, email: r.seller_email, commissionBps: r.commission_bps },
      gone: !live, available: live ? Math.max(0, Math.min(max, MAX_QTY)) : 0, quantity: m.quantity,
    };
  });
}

/** Groups priced lines by seller and adds delivery fees and totals (only counting lines that can be bought). */
async function summarise(lines, point = null) {
  const groups = new Map();
  for (const l of lines) {
    if (l.gone || l.available < 1) continue;
    const qty = Math.min(l.quantity, l.available);
    if (!groups.has(l.seller.id)) groups.set(l.seller.id, { seller: l.seller, lines: [], subtotalCents: 0 });
    const g = groups.get(l.seller.id);
    g.lines.push({ ...l, quantity: qty });
    g.subtotalCents += qty * l.priceCents;
  }
  const out = [...groups.values()].map((g) => ({ ...g, shippingCents: 0, seller: { id: g.seller.id, slug: g.seller.slug, name: g.seller.name, verified: g.seller.verified } }));
  out.forEach((g) => (g.totalCents = g.subtotalCents + g.shippingCents));
  // One parcel, one delivery fee, kept by RunnerMKT.
  const subtotal = out.reduce((n, g) => n + g.subtotalCents, 0), shipping = out.length && point ? point.fee_cents : 0;
  return { groups: out, subtotalCents: subtotal, shippingCents: shipping, totalCents: subtotal + shipping, currencies: [...new Set(lines.filter((l) => !l.gone).map((l) => l.currency))] };
}

const itemOut = (i) => ({ id: i.id, productId: i.product_id, name: i.product_name, label: i.variant_label, sku: i.sku, imageUrl: i.image_url, unitPriceCents: i.unit_price_cents, quantity: i.quantity, lineTotalCents: i.line_total_cents });
const eventOut = (e) => ({ status: e.status, by: e.actor_role, note: e.note, at: e.created_at });
const sellerOrderOut = (so, items, events = [], internal = false) => ({
  id: so.id, status: so.status, subtotalCents: so.subtotal_cents, shippingCents: so.shipping_cents, discountCents: so.discount_cents || 0, totalCents: so.total_cents,
  seller: { id: so.seller_id, name: so.seller_name, slug: so.seller_slug, verified: !!so.seller_verified }, cancelledBy: so.cancelled_by, cancelReason: so.cancel_reason, cancelledAt: so.cancelled_at,
  confirmedAt: so.confirmed_at, receivedAt: so.received_at, packedAt: so.packed_at, shippedAt: so.shipped_at, deliveredAt: so.delivered_at, carrier: so.carrier, trackingRef: so.tracking_ref,
  items: items.map(itemOut), timeline: events.map(eventOut),
  ...(internal ? { commissionBps: so.commission_bps, commissionCents: so.commission_cents } : {}),
});
const orderOut = (o, sellerOrders) => ({
  id: o.id, number: o.number, currency: o.currency, paymentMethod: o.payment_method, paymentStatus: o.payment_status, paidAt: o.paid_at, refundedCents: o.refunded_cents || 0, subtotalCents: o.subtotal_cents, shippingCents: o.shipping_cents, discountCents: o.discount_cents || 0, couponCode: o.coupon_code, guest: !o.customer_id, totalCents: o.total_cents,
  createdAt: o.created_at, note: o.note, contact: { name: o.contact_name, email: o.contact_email, phone: o.contact_phone },
  shipTo: { recipient: o.ship_recipient, phone: o.ship_phone, line1: o.ship_line1, line2: o.ship_line2, city: o.ship_city, region: o.ship_region, postalCode: o.ship_postal_code, country: o.ship_country },
  deliveryPoint: { id: o.delivery_point_id, name: o.delivery_point_name, type: o.delivery_point_type, latitude: o.delivery_point_lat == null ? null : Number(o.delivery_point_lat), longitude: o.delivery_point_lng == null ? null : Number(o.delivery_point_lng) },
  sellerOrders,
});

/** Loads seller orders (with seller names) and their items for a list of order ids. */
async function loadSellerOrders(orderIds, { internal = false } = {}) {
  if (orderIds.length === 0) return new Map();
  const so = (await query(
    `SELECT so.*, s.name AS seller_name, s.slug AS seller_slug, s.is_verified AS seller_verified FROM seller_orders so JOIN sellers s ON s.id = so.seller_id
      WHERE so.order_id = ANY($1::uuid[]) ORDER BY so.created_at, so.id`, [orderIds])).rows;
  const items = so.length ? (await query(`SELECT * FROM order_items WHERE seller_order_id = ANY($1::uuid[]) ORDER BY product_name, variant_label`, [so.map((s) => s.id)])).rows : [];
  const events = so.length ? (await query(`SELECT * FROM order_events WHERE seller_order_id = ANY($1::uuid[]) ORDER BY id`, [so.map((s) => s.id)])).rows : [];
  const map = new Map();
  for (const s of so) {
    if (!map.has(s.order_id)) map.set(s.order_id, []);
    map.get(s.order_id).push(sellerOrderOut(s, items.filter((i) => i.seller_order_id === s.id), events.filter((e) => e.seller_order_id === s.id), internal));
  }
  return map;
}

module.exports = { eventOut, cartBody, MAX_QTY, mergeItems, loadLines, summarise, orderOut, sellerOrderOut, itemOut, loadSellerOrders, loadPoint, pointOut };
