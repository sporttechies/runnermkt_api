// Checkout and "my orders" (mounted under /api/customer).
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");
const { cartBody, loadLines, summarise, orderOut, loadSellerOrders } = require("../orders/shared");

const placeBody = cartBody.extend({ addressId: z.string().uuid("Choose a delivery address"), note: opt(500) });

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await fn(client);
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const place = wrap(async (req, res) => {
  const b = placeBody.parse(req.body);
  if (b.items.length === 0) throw new HttpError(400, "Your cart is empty");
  if (!req.user.emailVerified) throw new HttpError(403, "Please confirm your email address before placing an order. You can resend the email from your account page.", "email_unverified");

  const result = await withTx(async (db) => {
    const addr = (await db.query(`SELECT * FROM customer_addresses WHERE id = $1 AND account_id = $2`, [b.addressId, req.user.id])).rows[0];
    if (!addr) throw new HttpError(400, "That delivery address wasn't found. Please choose another.");
    const lines = await loadLines(b.items, db, true);
    for (const l of lines) {
      if (l.gone) throw new HttpError(409, `${l.name ? `${l.name} (${l.label})` : "An item in your cart"} is no longer available. Please remove it and try again.`, "unavailable");
      if (l.available < l.quantity) throw new HttpError(409, l.available === 0 ? `${l.name} (${l.label}) just sold out. Please remove it and try again.` : `Only ${l.available} left of ${l.name} (${l.label}). Please lower the quantity.`, "stock");
    }
    const sum = await summarise(lines);
    if (sum.currencies.length > 1) throw new HttpError(409, "Items priced in different currencies can't be bought together. Please order them separately.");
    const currency = sum.currencies[0];
    const customer = (await db.query(`SELECT phone FROM customers WHERE account_id = $1`, [req.user.id])).rows[0];
    const number = "RM-" + (await db.query(`SELECT nextval('order_number_seq') AS n`)).rows[0].n;
    const order = (await db.query(
      `INSERT INTO orders (number, customer_id, currency, subtotal_cents, shipping_cents, total_cents, contact_name, contact_email, contact_phone,
         ship_recipient, ship_phone, ship_line1, ship_line2, ship_city, ship_region, ship_postal_code, ship_country, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [number, req.user.id, currency, sum.subtotalCents, sum.shippingCents, sum.totalCents, req.user.name, req.user.email, customer?.phone || addr.phone,
        addr.recipient, addr.phone, addr.line1, addr.line2, addr.city, addr.region, addr.postal_code, addr.country, b.note ?? null])).rows[0];
    const bySeller = new Map(lines.filter((l) => !l.gone).map((l) => [l.seller.id, l.seller]));
    for (const g of sum.groups) {
      const seller = bySeller.get(g.seller.id);
      const so = (await db.query(
        `INSERT INTO seller_orders (order_id, seller_id, subtotal_cents, shipping_cents, total_cents, commission_bps) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [order.id, g.seller.id, g.subtotalCents, g.shippingCents, g.totalCents, seller.commissionBps])).rows[0];
      for (const l of g.lines) {
        await db.query(
          `INSERT INTO order_items (seller_order_id, product_id, variant_id, product_name, variant_label, sku, image_url, unit_price_cents, quantity, line_total_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [so.id, l.productId, l.variantId, l.name, l.label, l.sku, l.imageUrl, l.priceCents, l.quantity, l.priceCents * l.quantity]);
        const v = (await db.query(`UPDATE product_variants SET stock = CASE WHEN track_stock THEN stock - $2 ELSE stock END, updated_at = now() WHERE id = $1 RETURNING stock, track_stock`, [l.variantId, l.quantity])).rows[0];
        if (v.track_stock) await db.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,'order',$4,$5)`, [l.variantId, -l.quantity, v.stock, number, req.user.id]);
      }
    }
    return { order, sellerEmails: [...bySeller.values()] };
  });
  const sellerOrders = (await loadSellerOrders([result.order.id])).get(result.order.id) || [];
  const full = orderOut(result.order, sellerOrders);
  notify.orderPlaced(full, result.sellerEmails);
  res.status(201).json({ data: full });
});

const list = wrap(async (req, res) => {
  const { rows } = await query(`SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.user.id]);
  const sellers = await loadSellerOrders(rows.map((o) => o.id));
  res.json({ data: rows.map((o) => orderOut(o, sellers.get(o.id) || [])) });
});

async function own(req) {
  const o = (await query(`SELECT * FROM orders WHERE number = $1 AND customer_id = $2`, [String(req.params.number).slice(0, 30), req.user.id])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  return o;
}
const get = wrap(async (req, res) => {
  const o = await own(req);
  res.json({ data: orderOut(o, (await loadSellerOrders([o.id])).get(o.id) || []) });
});

const cancelBody = z.object({ reason: opt(300) });
/** The customer can cancel one seller's part of an order until that seller confirms it. */
const cancel = wrap(async (req, res) => {
  const o = await own(req);
  const soId = uuid(req.params.sellerOrderId);
  const b = cancelBody.parse(req.body || {});
  const info = await withTx(async (db) => {
    const so = (await db.query(`SELECT * FROM seller_orders WHERE id = $1 AND order_id = $2 FOR UPDATE`, [soId, o.id])).rows[0];
    if (!so) throw new HttpError(404, "Order not found");
    if (so.status !== "pending") throw new HttpError(409, so.status === "cancelled" ? "This part of your order is already cancelled." : "The seller has already started this order, so it can't be cancelled here. Please contact the seller.", "not_cancellable");
    await restock(db, so.id, o.number, req.user.id);
    await db.query(`UPDATE seller_orders SET status = 'cancelled', cancelled_by = 'customer', cancel_reason = $2, cancelled_at = now(), updated_at = now() WHERE id = $1`, [so.id, b.reason ?? null]);
    return so;
  });
  const sellerOrders = (await loadSellerOrders([o.id])).get(o.id) || [];
  const full = orderOut(o, sellerOrders);
  notify.orderCancelled(full, sellerOrders.find((s) => s.id === info.id), "customer");
  res.json({ data: full });
});

/** Puts the items of a seller order back on the shelf. */
async function restock(db, sellerOrderId, number, actorId) {
  const items = (await db.query(`SELECT variant_id, quantity FROM order_items WHERE seller_order_id = $1 AND variant_id IS NOT NULL`, [sellerOrderId])).rows;
  for (const i of items) {
    const v = (await db.query(`UPDATE product_variants SET stock = CASE WHEN track_stock THEN stock + $2 ELSE stock END, updated_at = now() WHERE id = $1 RETURNING stock, track_stock`, [i.variant_id, i.quantity])).rows[0];
    if (v?.track_stock) await db.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,'order_cancelled',$4,$5)`, [i.variant_id, i.quantity, v.stock, number, actorId ?? null]);
  }
}

module.exports = { place, list, get, cancel, restock, withTx };
