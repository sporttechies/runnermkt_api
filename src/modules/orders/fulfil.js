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
  action: z.enum(["confirm", "receive", "pack", "dispatch", "deliver", "cancel"]),
  reason: opt(300),
});

// The seller confirms the order and drops the items off. RunnerMKT does the rest.
// action -> statuses it can start from, and who may do it
const RULES = {
  confirm: { from: ["pending"], to: "confirmed", roles: ["seller"] },
  receive: { from: ["confirmed"], to: "received", roles: ["admin"] },
  pack: { from: ["received"], to: "packed", roles: ["admin"] },
  dispatch: { from: ["packed"], to: "out_for_delivery", roles: ["admin"] },
  deliver: { from: ["out_for_delivery"], to: "delivered", roles: ["admin"] },
  cancel: { from: { seller: ["pending", "confirmed"], admin: ["pending", "confirmed", "received", "packed", "out_for_delivery"] }, to: "cancelled", roles: ["seller", "admin"] },
};
const WHY = { pending: "is still waiting for the seller", confirmed: "is waiting for the seller to drop the items off", received: "is already at RunnerMKT", packed: "is already packed", out_for_delivery: "is already out for delivery", delivered: "is already delivered", cancelled: "is already cancelled" };
const TIME_COL = { received: "received_at", packed: "packed_at", out_for_delivery: "shipped_at", delivered: "delivered_at", confirmed: "confirmed_at" };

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
    if (action === "receive" && so.payment_method !== "cod" && so.payment_status !== "paid") throw new HttpError(409, "This order hasn't been paid yet.", "awaiting_payment");

    if (action === "cancel") {
      if (!body.reason || body.reason.length < 3) throw new HttpError(400, "Please give a short reason. The customer will see it.");
      await restock(db, so.id, so.number, actorId);
      await db.query(`UPDATE seller_orders SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3, cancelled_at = now(), updated_at = now() WHERE id = $1`, [so.id, who, body.reason]);
      await event(db, so.id, "cancelled", who, body.reason);
    } else if (action === "deliver") {
      // RunnerMKT has the customer's money (cash on delivery included), so it owes the seller the items less commission.
      // A coupon is paid for by RunnerMKT; the delivery fee is RunnerMKT's.
      const commission = Math.round((so.subtotal_cents * so.commission_bps) / 10000);
      await db.query(`UPDATE seller_orders SET status = 'delivered', delivered_at = now(), commission_cents = $2, updated_at = now() WHERE id = $1`, [so.id, commission]);
      const owed = so.subtotal_cents - commission;
      if (owed > 0) await db.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents, note, created_by) VALUES ($1,$2,'sale',$3,$4,$5)`, [so.seller_id, so.id, owed, `Order ${so.number} delivered, less ${commission ? "commission" : "no commission"}`, actorId]);
      await event(db, so.id, "delivered", who);
      if (so.payment_method === "cod") {
        // The cash was collected at the door: once every live part is delivered the order counts as paid.
        const open = (await db.query(`SELECT 1 FROM seller_orders WHERE order_id = $1 AND status NOT IN ('delivered','cancelled') LIMIT 1`, [so.order_id])).rowCount;
        if (!open) await db.query(`UPDATE orders SET payment_status = 'paid', paid_at = COALESCE(paid_at, now()) WHERE id = $1`, [so.order_id]);
      }
    } else {
      const to = rule.to;
      await db.query(`UPDATE seller_orders SET status = $2, ${TIME_COL[to]} = now(), updated_at = now() WHERE id = $1`, [so.id, to]);
      await event(db, so.id, to, who);
    }
    return { orderId: so.order_id, sellerOrderId: so.id, number: so.number };
  });
}

module.exports = { withTx, restock, event, transitionBody, applyAction };
