// Moving a seller's part of an order through its life, and the money that follows.
const { z } = require("zod");
const { pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");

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

/** Puts the items of a seller order back on the shelf. */
async function restock(db, sellerOrderId, number, actorId) {
  const items = (await db.query(`SELECT variant_id, quantity FROM order_items WHERE seller_order_id = $1 AND variant_id IS NOT NULL`, [sellerOrderId])).rows;
  for (const i of items) {
    const v = (await db.query(`UPDATE product_variants SET stock = CASE WHEN track_stock THEN stock + $2 ELSE stock END, updated_at = now() WHERE id = $1 RETURNING stock, track_stock`, [i.variant_id, i.quantity])).rows[0];
    if (v?.track_stock) await db.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,'order_cancelled',$4,$5)`, [i.variant_id, i.quantity, v.stock, number, actorId ?? null]);
  }
}

const event = (db, soId, status, role, note) =>
  db.query(`INSERT INTO order_events (seller_order_id, status, actor_role, note) VALUES ($1,$2,$3,$4)`, [soId, status, role, note ?? null]);

const transitionBody = z.object({
  action: z.enum(["confirm", "ship", "deliver", "cancel"]),
  carrier: opt(60),
  trackingRef: opt(80),
  reason: opt(300),
});

// action -> statuses it can start from, and who may do it
const RULES = {
  confirm: { from: ["pending"], to: "confirmed", roles: ["seller"] },
  ship: { from: ["confirmed"], to: "shipped", roles: ["seller"] },
  deliver: { from: ["shipped"], to: "delivered", roles: ["seller"] },
  cancel: { from: { seller: ["pending", "confirmed"], admin: ["pending", "confirmed", "shipped"] }, to: "cancelled", roles: ["seller", "admin"] },
};
const WHY = { pending: "is still waiting for the seller", confirmed: "is already confirmed", shipped: "is already on its way", delivered: "is already delivered", cancelled: "is already cancelled" };

/**
 * Applies one action to a seller order inside a transaction. `who` is "seller" or "admin".
 * Returns the updated row and the order number (for emails).
 */
async function applyAction({ sellerOrderId, scope, action, who, actorId, body }) {
  const rule = RULES[action];
  if (!rule || !rule.roles.includes(who)) throw new HttpError(403, "You can't do that");
  return withTx(async (db) => {
    const so = (await db.query(
      `SELECT so.*, o.number, o.coupon_code, o.payment_method, o.payment_status FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1 ${scope ? "AND so.seller_id = $2" : ""} FOR UPDATE OF so`,
      scope ? [sellerOrderId, scope] : [sellerOrderId])).rows[0];
    if (!so) throw new HttpError(404, "Order not found");
    const from = Array.isArray(rule.from) ? rule.from : rule.from[who];
    if (!from.includes(so.status)) throw new HttpError(409, `This order ${WHY[so.status] || "can't be changed now"}.`, "bad_transition");

    if (action === "confirm" && so.payment_method !== "cod" && so.payment_status !== "paid") throw new HttpError(409, "This order hasn't been paid yet. You can confirm it as soon as the payment arrives.", "awaiting_payment");

    if (action === "cancel") {
      if (!body.reason || body.reason.length < 3) throw new HttpError(400, "Please give a short reason. The customer will see it.");
      await restock(db, so.id, so.number, actorId);
      await db.query(`UPDATE seller_orders SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3, cancelled_at = now(), updated_at = now() WHERE id = $1`, [so.id, who, body.reason]);
      await event(db, so.id, "cancelled", who, body.reason);
    } else if (action === "confirm") {
      await db.query(`UPDATE seller_orders SET status = 'confirmed', confirmed_at = now(), updated_at = now() WHERE id = $1`, [so.id]);
      await event(db, so.id, "confirmed", who);
    } else if (action === "ship") {
      await db.query(`UPDATE seller_orders SET status = 'shipped', shipped_at = now(), carrier = $2, tracking_ref = $3, updated_at = now() WHERE id = $1`, [so.id, body.carrier ?? null, body.trackingRef ?? null]);
      await event(db, so.id, "shipped", who, [body.carrier, body.trackingRef].filter(Boolean).join(" · ") || null);
    } else {
      // Delivered: the seller collected the cash, so the commission on the items becomes owed to RunnerMKT.
      const commission = Math.round((so.subtotal_cents * so.commission_bps) / 10000);
      await db.query(`UPDATE seller_orders SET status = 'delivered', delivered_at = now(), commission_cents = $2, updated_at = now() WHERE id = $1`, [so.id, commission]);
      if (so.payment_method === "cod") {
        if (commission > 0) await db.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents, note, created_by) VALUES ($1,$2,'commission',$3,$4,$5)`, [so.seller_id, so.id, -commission, `Commission on order ${so.number}`, actorId]);
        // A coupon is paid for by RunnerMKT: the seller collected less cash, so that amount is credited to their account.
        if (so.discount_cents > 0) await db.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents, note, created_by) VALUES ($1,$2,'coupon',$3,$4,$5)`, [so.seller_id, so.id, so.discount_cents, `Coupon ${so.coupon_code} on order ${so.number}, paid by RunnerMKT`, actorId]);
      } else {
        // Paid to RunnerMKT up front, so RunnerMKT owes the seller the items and delivery fee, less commission (coupons were already covered by RunnerMKT).
        const owed = so.subtotal_cents + so.shipping_cents - commission;
        if (owed > 0) await db.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents, note, created_by) VALUES ($1,$2,'sale',$3,$4,$5)`, [so.seller_id, so.id, owed, `Order ${so.number} paid online, less ${commission ? "commission" : "no commission"}`, actorId]);
      }
      await event(db, so.id, "delivered", who);
    }
    return { orderId: so.order_id, sellerOrderId: so.id, number: so.number };
  });
}

module.exports = { withTx, restock, event, transitionBody, applyAction };
