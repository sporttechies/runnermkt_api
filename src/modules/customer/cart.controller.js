// The signed-in customer's cart (guests keep theirs in the browser and merge it in when they sign in).
const { z } = require("zod");
const { pool, query } = require("../../config/db");
const { wrap } = require("../admin/util");

const MAX_LINES = 40;
const body = z.object({ items: z.array(z.object({ variantId: z.string().uuid(), quantity: z.number().int().min(1).max(99) })).max(MAX_LINES * 2) });

// One line per variant, capped; unknown variants are dropped by the join below.
const tidy = (items) => { const m = new Map(); for (const i of items) m.set(i.variantId, Math.min(99, Math.max(m.get(i.variantId) || 0, i.quantity))); return [...m].slice(0, MAX_LINES); };
const read = async (db, accountId) => (await db.query(
  `SELECT variant_id, quantity FROM cart_items WHERE account_id = $1 ORDER BY updated_at DESC LIMIT ${MAX_LINES}`, [accountId])).rows.map((r) => ({ variantId: r.variant_id, quantity: r.quantity }));

const get = wrap(async (req, res) => { res.json({ items: await read({ query }, req.user.id) }); });

// Replace the whole cart with what this device shows.
const put = wrap(async (req, res) => {
  const lines = tidy(body.parse(req.body).items);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`DELETE FROM cart_items WHERE account_id = $1`, [req.user.id]);
    if (lines.length) await db.query(
      `INSERT INTO cart_items (account_id, variant_id, quantity) SELECT $1, v.id, t.q FROM unnest($2::uuid[], $3::int[]) AS t(id, q) JOIN product_variants v ON v.id = t.id`,
      [req.user.id, lines.map((l) => l[0]), lines.map((l) => l[1])]);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK").catch(() => {}); throw e; } finally { db.release(); }
  res.json({ items: await read({ query }, req.user.id) });
});

// On sign-in: add what the browser holds to the saved cart (the larger quantity wins, so nothing doubles up).
const merge = wrap(async (req, res) => {
  const lines = tidy(body.parse(req.body).items);
  if (lines.length) {
    await query(
      `INSERT INTO cart_items (account_id, variant_id, quantity) SELECT $1, v.id, t.q FROM unnest($2::uuid[], $3::int[]) AS t(id, q) JOIN product_variants v ON v.id = t.id
       ON CONFLICT (account_id, variant_id) DO UPDATE SET quantity = GREATEST(cart_items.quantity, EXCLUDED.quantity), updated_at = now()`,
      [req.user.id, lines.map((l) => l[0]), lines.map((l) => l[1])]);
    await query(`DELETE FROM cart_items WHERE account_id = $1 AND variant_id NOT IN (SELECT variant_id FROM cart_items WHERE account_id = $1 ORDER BY updated_at DESC LIMIT ${MAX_LINES})`, [req.user.id]);
  }
  res.json({ items: await read({ query }, req.user.id) });
});

module.exports = { get, put, merge };
