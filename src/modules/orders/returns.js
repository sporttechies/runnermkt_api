// Returns: the customer asks, the seller (or the team) decides, receives the goods and refunds.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const settings = require("../../shared/settings");
const { opt } = require("../seller/shape");
const { withTx } = require("./fulfil");

const REASONS = { wrong_size: "Wrong size or fit", damaged: "Damaged or faulty", not_as_described: "Not as described", changed_mind: "Changed my mind", other: "Something else" };

const returnBody = z.object({
  reason: z.enum(Object.keys(REASONS), { message: "Choose a reason" }),
  details: opt(500),
  items: z.array(z.object({ orderItemId: z.string().uuid(), quantity: z.coerce.number().int().min(1).max(99) })).min(1, "Choose at least one item").max(40),
});

const returnOut = (r, items) => ({
  id: r.id, status: r.status, reason: r.reason, reasonLabel: REASONS[r.reason], details: r.details, refundCents: r.refund_cents, responseNote: r.response_note,
  createdAt: r.created_at, updatedAt: r.updated_at, items: items.filter((i) => i.return_id === r.id).map((i) => ({ orderItemId: i.order_item_id, name: i.product_name, label: i.variant_label, quantity: i.quantity, unitPriceCents: i.unit_price_cents })),
});

async function loadReturns(soIds) {
  if (!soIds.length) return new Map();
  const rs = (await query(`SELECT * FROM return_requests WHERE seller_order_id = ANY($1::uuid[]) ORDER BY created_at DESC`, [soIds])).rows;
  const items = rs.length ? (await query(`SELECT ri.*, i.product_name, i.variant_label, i.unit_price_cents FROM return_items ri JOIN order_items i ON i.id = ri.order_item_id WHERE ri.return_id = ANY($1::uuid[])`, [rs.map((r) => r.id)])).rows : [];
  const map = new Map();
  for (const r of rs) { if (!map.has(r.seller_order_id)) map.set(r.seller_order_id, []); map.get(r.seller_order_id).push(returnOut(r, items)); }
  return map;
}

/** Files a return for items of one delivered seller order. */
async function requestReturn(order, sellerOrderId, input) {
  const b = returnBody.parse(input);
  const cfg = await settings.get("returns");
  const created = await withTx(async (db) => {
    const so = (await db.query(`SELECT * FROM seller_orders WHERE id = $1 AND order_id = $2 FOR UPDATE`, [sellerOrderId, order.id])).rows[0];
    if (!so) throw new HttpError(404, "Order not found");
    if (so.status !== "delivered") throw new HttpError(409, "You can ask for a return once this part of your order has been delivered.", "not_delivered");
    const until = new Date(so.delivered_at).getTime() + cfg.windowDays * 86400000;
    if (Date.now() > until) throw new HttpError(409, `The ${cfg.windowDays}-day return period for this order has ended.`, "return_window");
    const items = (await db.query(`SELECT * FROM order_items WHERE seller_order_id = $1`, [so.id])).rows;
    // Items already in an open or finished return can't be returned twice.
    const used = (await db.query(
      `SELECT ri.order_item_id, sum(ri.quantity)::int AS n FROM return_items ri JOIN return_requests r ON r.id = ri.return_id
        WHERE r.seller_order_id = $1 AND r.status <> 'rejected' GROUP BY ri.order_item_id`, [so.id])).rows;
    const usedBy = new Map(used.map((u) => [u.order_item_id, u.n]));
    const merged = new Map();
    for (const it of b.items) merged.set(it.orderItemId, (merged.get(it.orderItemId) || 0) + it.quantity);
    let refund = 0;
    for (const [id, qty] of merged) {
      const item = items.find((i) => i.id === id);
      if (!item) throw new HttpError(400, "One of the items isn't part of this order.");
      if (qty + (usedBy.get(id) || 0) > item.quantity) throw new HttpError(409, `You can return at most ${item.quantity - (usedBy.get(id) || 0)} of ${item.product_name}.`, "return_qty");
      refund += item.unit_price_cents * qty;
    }
    // The customer only paid the discounted price, so a coupon's share is not refunded in cash.
    if (so.discount_cents > 0 && so.subtotal_cents > 0) refund = Math.round((refund * (so.subtotal_cents - so.discount_cents)) / so.subtotal_cents);
    const r = (await db.query(`INSERT INTO return_requests (seller_order_id, reason, details, refund_cents) VALUES ($1,$2,$3,$4) RETURNING *`, [so.id, b.reason, b.details ?? null, refund])).rows[0];
    for (const [id, qty] of merged) await db.query(`INSERT INTO return_items (return_id, order_item_id, quantity) VALUES ($1,$2,$3)`, [r.id, id, qty]);
    return { returnId: r.id, sellerId: so.seller_id, soId: so.id };
  });
  return created;
}

const actionBody = z.object({ action: z.enum(["approve", "reject", "receive", "refund"]), note: opt(300), restock: z.boolean().optional() });
const FLOW = {
  approve: { from: "requested", to: "approved" },
  reject: { from: "requested", to: "rejected" },
  receive: { from: "approved", to: "received" },
  refund: { from: "received", to: "refunded" },
};
const WHY = { requested: "is waiting for a decision", approved: "was already approved", rejected: "was rejected", received: "was already received", refunded: "was already refunded" };

/** Moves a return along. `sellerId` limits a seller to their own returns; the team passes null. */
async function applyReturnAction({ returnId, sellerId, input, actorId }) {
  const b = actionBody.parse(input);
  const rule = FLOW[b.action];
  if (b.action === "reject" && (!b.note || b.note.length < 3)) throw new HttpError(400, "Please explain why, the customer will see it.");
  return withTx(async (db) => {
    const r = (await db.query(
      `SELECT r.*, so.seller_id, so.commission_bps, so.commission_cents, o.number, o.id AS order_id, o.payment_method FROM return_requests r JOIN seller_orders so ON so.id = r.seller_order_id JOIN orders o ON o.id = so.order_id
        WHERE r.id = $1 ${sellerId ? "AND so.seller_id = $2" : ""} FOR UPDATE OF r`, sellerId ? [returnId, sellerId] : [returnId])).rows[0];
    if (!r) throw new HttpError(404, "Return not found");
    if (r.status !== rule.from) throw new HttpError(409, `This return ${WHY[r.status]}.`, "bad_transition");
    // RunnerMKT collected the money (cash on delivery included), so only RunnerMKT sends a refund.
    if (b.action === "refund" && sellerId) throw new HttpError(403, "This order was paid to RunnerMKT, so RunnerMKT sends the refund to the customer. We'll do it now that you've received the items.", "admin_refund");
    await db.query(`UPDATE return_requests SET status = $2, response_note = COALESCE($3, response_note), updated_at = now() WHERE id = $1`, [r.id, rule.to, b.note ?? null]);
    if (b.action === "receive" && b.restock !== false) {
      const items = (await db.query(`SELECT i.variant_id, ri.quantity FROM return_items ri JOIN order_items i ON i.id = ri.order_item_id WHERE ri.return_id = $1 AND i.variant_id IS NOT NULL`, [r.id])).rows;
      for (const it of items) {
        const v = (await db.query(`UPDATE product_variants SET stock = CASE WHEN track_stock THEN stock + $2 ELSE stock END, updated_at = now() WHERE id = $1 RETURNING stock, track_stock`, [it.variant_id, it.quantity])).rows[0];
        if (v?.track_stock) await db.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,'return',$4,$5)`, [it.variant_id, it.quantity, v.stock, r.number, actorId ?? null]);
      }
    }
    if (b.action === "refund") {
      // The sale is reversed at full item prices: the seller gives back what RunnerMKT paid them (items less commission), whatever coupon the customer used.
      const gross = Number((await db.query(`SELECT COALESCE(sum(i.unit_price_cents * ri.quantity),0)::bigint AS n FROM return_items ri JOIN order_items i ON i.id = ri.order_item_id WHERE ri.return_id = $1`, [r.id])).rows[0].n);
      const back = r.commission_cents ? Math.round((gross * r.commission_bps) / 10000) : 0;
      {
        // RunnerMKT refunds the customer and takes the seller's share of that money back.
        if (r.refund_cents > 0) await db.query(`INSERT INTO payments (order_id, kind, method, status, amount_cents, receipt, paid_at, created_by) VALUES ($1,'refund','manual','paid',$2,$3,now(),$4)`, [r.order_id, r.refund_cents, `Return refund (${r.number})`, actorId ?? null]);
        const takeBack = gross - back;
        if (takeBack > 0) await db.query(`INSERT INTO ledger_entries (seller_id, seller_order_id, kind, amount_cents, note, created_by) VALUES ($1,$2,'return',$3,$4,$5)`, [r.seller_id, r.seller_order_id, -takeBack, `Refund to the customer for a return on order ${r.number}`, actorId ?? null]);
      }
    }
    return { returnId: r.id, status: rule.to, soId: r.seller_order_id };
  });
}

/** Return list rows for the seller app and the admin console. */
async function listReturns({ sellerId, status, limit = 50, offset = 0 }) {
  const where = [], vals = [];
  if (sellerId) { vals.push(sellerId); where.push(`so.seller_id = $${vals.length}`); }
  if (["requested", "approved", "rejected", "received", "refunded"].includes(status)) { vals.push(status); where.push(`r.status = $${vals.length}`); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query(`SELECT count(*)::int AS n FROM return_requests r JOIN seller_orders so ON so.id = r.seller_order_id ${w}`, vals)).rows[0].n;
  const rows = (await query(
    `SELECT r.*, o.number, o.currency, o.contact_name, s.name AS seller_name, so.id AS so_id, so.seller_id FROM return_requests r JOIN seller_orders so ON so.id = r.seller_order_id
       JOIN orders o ON o.id = so.order_id JOIN sellers s ON s.id = so.seller_id ${w} ORDER BY r.created_at DESC LIMIT ${limit} OFFSET ${offset}`, vals)).rows;
  const items = rows.length ? (await query(`SELECT ri.*, i.product_name, i.variant_label, i.unit_price_cents FROM return_items ri JOIN order_items i ON i.id = ri.order_item_id WHERE ri.return_id = ANY($1::uuid[])`, [rows.map((r) => r.id)])).rows : [];
  return { total, data: rows.map((r) => ({ ...returnOut(r, items), orderNumber: r.number, currency: r.currency, customerName: r.contact_name, sellerName: r.seller_name, sellerOrderId: r.so_id })) };
}

module.exports = { REASONS, returnBody, returnOut, loadReturns, requestReturn, actionBody, applyReturnAction, listReturns };
