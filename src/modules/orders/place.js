// Turns a cart into an order. Used by signed-in customers and by guests (no account).
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { loadLines, summarise, orderOut, loadSellerOrders, loadPoint } = require("./shared");
const { withTx, event } = require("./fulfil");
const coupons = require("./coupons");
const payments = require("../payments/core");

/**
 * contact: {name, email, phone}; deliveryPointId: one of the active delivery points; deliveryNote: "ask for Anna at reception".
 * customerId is null for a guest order. Returns the order as the customer sees it.
 */
async function createOrder({ customerId, contact, deliveryPointId, deliveryNote, items, note, couponCode, paymentMethod = "cod" }) {
  if (items.length === 0) throw new HttpError(400, "Your cart is empty");
  await payments.assertMethod(paymentMethod);
  const result = await withTx(async (db) => {
    const lines = await loadLines(items, db, true);
    for (const l of lines) {
      if (l.gone) throw new HttpError(409, `${l.name ? `${l.name} (${l.label})` : "An item in your cart"} is no longer available. Please remove it and try again.`, "unavailable");
      if (l.available < l.quantity) throw new HttpError(409, l.available === 0 ? `${l.name} (${l.label}) just sold out. Please remove it and try again.` : `Only ${l.available} left of ${l.name} (${l.label}). Please lower the quantity.`, "stock");
    }
    const point = await loadPoint(deliveryPointId, db);
    if (!point) throw new HttpError(400, "Please choose where we should deliver your order.", "delivery_point");
    const sum = await summarise(lines, point);
    if (sum.currencies.length > 1) throw new HttpError(409, "Items priced in different currencies can't be bought together. Please order them separately.");
    const currency = sum.currencies[0];

    let discount = 0, coupon = null, shares = sum.groups.map(() => 0);
    if (couponCode && String(couponCode).trim()) {
      const r = await coupons.evaluate(db, couponCode, { subtotalCents: sum.subtotalCents, email: contact.email }, true);
      coupon = r.coupon; discount = r.discountCents;
      shares = coupons.allocate(sum.groups, discount);
      await db.query(`UPDATE coupons SET used_count = used_count + 1, updated_at = now() WHERE id = $1`, [coupon.id]);
    }

    const number = "RM-" + (await db.query(`SELECT nextval('order_number_seq') AS n`)).rows[0].n;
    const order = (await db.query(
      `INSERT INTO orders (number, customer_id, payment_method, currency, subtotal_cents, shipping_cents, discount_cents, coupon_code, total_cents, contact_name, contact_email, contact_phone,
         ship_recipient, ship_phone, ship_line1, ship_line2, ship_city, ship_region, ship_postal_code, ship_country, note, delivery_point_id, delivery_point_name, delivery_point_type, delivery_point_lat, delivery_point_lng)
       VALUES ($1,$2,$21,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$22,$23,$24,$25,$26) RETURNING *`,
      [number, customerId, currency, sum.subtotalCents, sum.shippingCents, discount, coupon ? coupon.code : null, sum.totalCents - discount, contact.name, contact.email, contact.phone,
        contact.name, contact.phone, point.name, deliveryNote ?? null, "Iten", "Elgeyo-Marakwet", null, "Kenya", note ?? null, paymentMethod, point.id, point.name, point.type, point.latitude, point.longitude])).rows[0];
    if (paymentMethod === "invoice") await payments.createInvoice(db, order.id);
    const bySeller = new Map(lines.filter((l) => !l.gone).map((l) => [l.seller.id, l.seller]));
    for (const [i, g] of sum.groups.entries()) {
      const seller = bySeller.get(g.seller.id);
      const so = (await db.query(
        `INSERT INTO seller_orders (order_id, seller_id, subtotal_cents, shipping_cents, discount_cents, total_cents, commission_bps) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [order.id, g.seller.id, g.subtotalCents, g.shippingCents, shares[i], g.totalCents - shares[i], seller.commissionBps])).rows[0];
      await event(db, so.id, "pending", customerId ? "customer" : "guest");
      for (const l of g.lines) {
        await db.query(
          `INSERT INTO order_items (seller_order_id, product_id, variant_id, product_name, variant_label, sku, image_url, unit_price_cents, quantity, line_total_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [so.id, l.productId, l.variantId, l.name, l.label, l.sku, l.imageUrl, l.priceCents, l.quantity, l.priceCents * l.quantity]);
        const v = (await db.query(`UPDATE product_variants SET stock = CASE WHEN track_stock THEN stock - $2 ELSE stock END, updated_at = now() WHERE id = $1 RETURNING stock, track_stock`, [l.variantId, l.quantity])).rows[0];
        if (v.track_stock) await db.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,'order',$4,$5)`, [l.variantId, -l.quantity, v.stock, number, customerId]);
      }
    }
    return { order, sellerEmails: [...bySeller.values()] };
  });
  const sellerOrders = (await loadSellerOrders([result.order.id])).get(result.order.id) || [];
  const full = orderOut(result.order, sellerOrders);
  notify.orderPlaced(full, result.sellerEmails);
  return full;
}

module.exports = { createOrder };
