// Wishlist: the product ids a signed-in customer has hearted. (Guests keep theirs in the browser.)
const { z } = require("zod");
const { query } = require("../../config/db");
const { wrap, uuid } = require("../admin/util");

const ids = wrap(async (req, res) => {
  const { rows } = await query(`SELECT product_id FROM wishlist_items WHERE account_id = $1 ORDER BY created_at DESC LIMIT 500`, [req.user.id]);
  res.json({ ids: rows.map((r) => r.product_id) });
});
const add = wrap(async (req, res) => {
  const id = uuid(req.params.productId);
  await query(`INSERT INTO wishlist_items (account_id, product_id) SELECT $1, p.id FROM products p WHERE p.id = $2 ON CONFLICT DO NOTHING`, [req.user.id, id]);
  res.json({ ok: true });
});
const remove = wrap(async (req, res) => {
  await query(`DELETE FROM wishlist_items WHERE account_id = $1 AND product_id = $2`, [req.user.id, uuid(req.params.productId)]);
  res.json({ ok: true });
});
const merge = wrap(async (req, res) => {
  const b = z.object({ ids: z.array(z.string().uuid()).max(200) }).parse(req.body);
  if (b.ids.length) await query(`INSERT INTO wishlist_items (account_id, product_id) SELECT $1, p.id FROM products p WHERE p.id = ANY($2::uuid[]) ON CONFLICT DO NOTHING`, [req.user.id, b.ids]);
  const { rows } = await query(`SELECT product_id FROM wishlist_items WHERE account_id = $1 ORDER BY created_at DESC LIMIT 500`, [req.user.id]);
  res.json({ ids: rows.map((r) => r.product_id) });
});

module.exports = { ids, add, remove, merge };
