// Money between RunnerMKT and a seller. Amounts are signed from the seller's side: negative = owed to RunnerMKT.
const { query } = require("../../config/db");

const entryOut = (e) => ({ id: Number(e.id), kind: e.kind, amountCents: e.amount_cents, note: e.note, reference: e.reference, orderNumber: e.order_number ?? null, createdAt: e.created_at });

async function sellerSummary(sellerId) {
  const [sales, open, bal] = await Promise.all([
    query(`SELECT count(*)::int AS n, COALESCE(sum(subtotal_cents),0)::bigint AS sales, COALESCE(sum(commission_cents),0)::bigint AS commission
             FROM seller_orders WHERE seller_id = $1 AND status = 'delivered'`, [sellerId]),
    query(`SELECT count(*)::int AS n, COALESCE(sum(subtotal_cents),0)::bigint AS value FROM seller_orders WHERE seller_id = $1 AND status IN ('pending','confirmed','received','packed','out_for_delivery')`, [sellerId]),
    query(`SELECT COALESCE(sum(amount_cents),0)::bigint AS balance FROM ledger_entries WHERE seller_id = $1`, [sellerId]),
  ]);
  const s = sales.rows[0];
  return {
    deliveredOrders: s.n, salesCents: Number(s.sales), commissionCents: Number(s.commission), netCents: Number(s.sales) - Number(s.commission),
    openOrders: open.rows[0].n, openValueCents: Number(open.rows[0].value), balanceCents: Number(bal.rows[0].balance),
  };
}

async function sellerEntries(sellerId, { limit = 50, offset = 0 } = {}) {
  const total = (await query(`SELECT count(*)::int AS n FROM ledger_entries WHERE seller_id = $1`, [sellerId])).rows[0].n;
  const { rows } = await query(
    `SELECT e.*, o.number AS order_number FROM ledger_entries e LEFT JOIN seller_orders so ON so.id = e.seller_order_id LEFT JOIN orders o ON o.id = so.order_id
      WHERE e.seller_id = $1 ORDER BY e.id DESC LIMIT ${limit} OFFSET ${offset}`, [sellerId]);
  return { total, data: rows.map(entryOut) };
}

module.exports = { sellerSummary, sellerEntries, entryOut };
