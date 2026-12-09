// A seller's own products: create, edit, variants, photos, stock and the review flow.
// Product flow: draft -> submit -> pending_review -> (admin) published, or back to draft with a note.
// Every product / variant / photo id is checked against the signed-in seller; "not yours" looks exactly like "not found".
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { uniqueSlug } = require("../../shared/slug");
const cloudinary = require("../../shared/cloudinary");
const { checkImageDataUrl } = require("../../shared/image-upload");
const notify = require("../../shared/mail/notify");
const { wrap, uuid } = require("../admin/util");
const { mailOut } = require("./shape");
const cat = require("../catalogue/shared");

const MAX_IMAGES = 8;

// ---- guards (they throw; `guard` turns that into Express middleware)
const guard = (fn) => (req, res, next) => fn(req, res).then(() => next(), next);
const ownProduct = guard(async (req) => {
  const id = uuid(req.params.id);
  const r = (await query(`SELECT seller_id, status FROM products WHERE id = $1`, [id])).rows[0];
  if (!r || r.seller_id !== req.seller.id) throw new HttpError(404, "Product not found");
  req.productStatus = r.status;
});
const ownVariant = guard(async (req) => {
  const id = uuid(req.params.variantId);
  const r = (await query(`SELECT p.id, p.seller_id, p.status FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = $1 AND p.id = $2`, [id, uuid(req.params.id)])).rows[0];
  if (!r || r.seller_id !== req.seller.id) throw new HttpError(404, "Option not found");
  req.productStatus = r.status;
});
const ownImage = guard(async (req) => {
  const id = uuid(req.params.imageId);
  const r = (await query(`SELECT p.seller_id, p.status FROM product_images i JOIN products p ON p.id = i.product_id WHERE i.id = $1 AND p.id = $2`, [id, uuid(req.params.id)])).rows[0];
  if (!r || r.seller_id !== req.seller.id) throw new HttpError(404, "Photo not found");
  req.productStatus = r.status;
});
/** Content can't change while the team is reviewing it. */
const notInReview = (req, _res, next) =>
  req.productStatus === "pending_review" ? next(new HttpError(409, "This product is being reviewed. Withdraw it first if you want to change it.")) : next();

async function checkCategory(id) {
  if (!id) return;
  if (!(await query(`SELECT 1 FROM categories WHERE id = $1 AND active`, [id])).rows.length) throw new HttpError(400, "Choose one of the listed categories");
}
const skuTaken = (e) => e.code === "23505" && /sku/i.test(e.constraint || e.detail || "");

// ---- list / read
const list = wrap(async (req, res) => {
  const where = [`p.seller_id = $1`], vals = [req.seller.id];
  const status = String(req.query.status || "");
  if (["draft", "pending_review", "published", "archived"].includes(status)) { vals.push(status); where.push(`p.status = $${vals.length}`); }
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { vals.push(`%${q}%`); where.push(`(p.name ILIKE $${vals.length} OR p.brand ILIKE $${vals.length})`); }
  const [data, counts] = await Promise.all([
    cat.listProducts({ where, vals, limit: 200 }),
    query(`SELECT status, count(*)::int AS n FROM products WHERE seller_id = $1 GROUP BY status`, [req.seller.id]),
  ]);
  res.json({ data, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});
const get = wrap(async (req, res) => res.json({ data: await cat.loadProduct(uuid(req.params.id)) }));

const categories = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT id, name FROM categories WHERE active ORDER BY sort_order, lower(name)`);
  res.json({ data: rows });
});

// ---- create / update / delete
const create = wrap(async (req, res) => {
  const b = cat.productBody.partial({ categoryId: true, summary: true, description: true, brand: true, currency: true, tags: true }).parse(req.body);
  await checkCategory(b.categoryId);
  const client = await pool.connect();
  let id;
  try {
    await client.query("BEGIN");
    const slug = await uniqueSlug("products", b.name, client);
    id = (await client.query(
      `INSERT INTO products (seller_id, slug, name, category_id, summary, description, brand, currency, tags) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [req.seller.id, slug, b.name, b.categoryId ?? null, b.summary ?? null, b.description ?? null, b.brand ?? null, b.currency ?? "KES", b.tags ?? []])).rows[0].id;
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.status(201).json({ data: await cat.loadProduct(id) });
});

const COLS = { name: "name", categoryId: "category_id", summary: "summary", description: "description", brand: "brand", currency: "currency", tags: "tags" };
const update = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = cat.productBody.partial().parse(req.body);
  if (b.categoryId !== undefined) await checkCategory(b.categoryId);
  const sets = [], vals = [id];
  for (const [k, col] of Object.entries(COLS)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE products SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  res.json({ data: await cat.loadProduct(id) });
});

// Only drafts can be deleted; anything that was ever live is hidden instead, so order history stays intact.
const remove = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  if (req.productStatus !== "draft") throw new HttpError(409, "Only drafts can be deleted. Hide the product instead.");
  const imgs = (await query(`SELECT public_id FROM product_images WHERE product_id = $1`, [id])).rows;
  await query(`DELETE FROM products WHERE id = $1`, [id]);
  await Promise.all(imgs.map((i) => cloudinary.deleteImage(i.public_id)));
  res.json({ ok: true });
});

// ---- variants
const variantCreate = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = cat.variantBody.parse({ ...cat.VARIANT_DEFAULTS, ...req.body });
  const order = (await query(`SELECT coalesce(max(sort_order), -1) + 1 AS n FROM product_variants WHERE product_id = $1`, [id])).rows[0].n;
  try {
    const v = (await query(
      `INSERT INTO product_variants (product_id, sku, label, price_cents, compare_at_cents, stock, track_stock, low_stock_threshold, active, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [id, b.sku, b.label, b.priceCents, b.compareAtCents, b.stock, b.trackStock, b.lowStockThreshold, b.active, order])).rows[0];
    if (b.stock > 0) await query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, actor_id) VALUES ($1,$2,$2,'initial',$3)`, [v.id, b.stock, req.user.id]);
  } catch (e) {
    if (skuTaken(e)) throw new HttpError(409, "That SKU is already used by another option.");
    throw e;
  }
  await query(`UPDATE products SET updated_at = now() WHERE id = $1`, [id]);
  res.status(201).json({ data: await cat.loadProduct(id) });
});

const variantUpdate = wrap(async (req, res) => {
  const pid = uuid(req.params.id), vid = uuid(req.params.variantId);
  const cur = (await query(`SELECT * FROM product_variants WHERE id = $1`, [vid])).rows[0];
  const merged = cat.variantBody.parse({
    label: cur.label, sku: cur.sku, priceCents: cur.price_cents, compareAtCents: cur.compare_at_cents, stock: cur.stock, trackStock: cur.track_stock,
    lowStockThreshold: cur.low_stock_threshold, active: cur.active, ...req.body,
  });
  try {
    await query(
      `UPDATE product_variants SET sku=$2, label=$3, price_cents=$4, compare_at_cents=$5, stock=$6, track_stock=$7, low_stock_threshold=$8, active=$9, updated_at=now() WHERE id=$1`,
      [vid, merged.sku, merged.label, merged.priceCents, merged.compareAtCents, merged.stock, merged.trackStock, merged.lowStockThreshold, merged.active]);
  } catch (e) {
    if (skuTaken(e)) throw new HttpError(409, "That SKU is already used by another option.");
    throw e;
  }
  if (merged.stock !== cur.stock)
    await query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, actor_id) VALUES ($1,$2,$3,'edited',$4)`, [vid, merged.stock - cur.stock, merged.stock, req.user.id]);
  await query(`UPDATE products SET updated_at = now() WHERE id = $1`, [pid]);
  res.json({ data: await cat.loadProduct(pid) });
});

const variantRemove = wrap(async (req, res) => {
  const pid = uuid(req.params.id), vid = uuid(req.params.variantId);
  if (req.productStatus === "published" && (await query(`SELECT count(*)::int AS n FROM product_variants WHERE product_id = $1 AND active AND id <> $2`, [pid, vid])).rows[0].n === 0)
    throw new HttpError(409, "A live product needs at least one active option. Hide the product instead.");
  await query(`DELETE FROM product_variants WHERE id = $1`, [vid]);
  await query(`UPDATE products SET updated_at = now() WHERE id = $1`, [pid]);
  res.json({ data: await cat.loadProduct(pid) });
});

// ---- photos
const imageAdd = wrap(async (req, res) => {
  const pid = uuid(req.params.id);
  const b = z.object({ dataUrl: z.string().max(4_000_000), alt: z.string().trim().max(160).optional() }).parse(req.body);
  if ((await query(`SELECT count(*)::int AS n FROM product_images WHERE product_id = $1`, [pid])).rows[0].n >= MAX_IMAGES) throw new HttpError(400, `You can add up to ${MAX_IMAGES} photos per product.`);
  checkImageDataUrl(b.dataUrl, { label: "Photo" });
  const up = await cloudinary.uploadImage(b.dataUrl, `products/${req.seller.id}`);
  const order = (await query(`SELECT coalesce(max(sort_order), -1) + 1 AS n FROM product_images WHERE product_id = $1`, [pid])).rows[0].n;
  await query(`INSERT INTO product_images (product_id, url, public_id, alt, sort_order) VALUES ($1,$2,$3,$4,$5)`, [pid, up.url, up.publicId, b.alt ?? null, order]);
  await query(`UPDATE products SET updated_at = now() WHERE id = $1`, [pid]);
  res.status(201).json({ data: await cat.loadProduct(pid) });
});

const imageRemove = wrap(async (req, res) => {
  const pid = uuid(req.params.id), iid = uuid(req.params.imageId);
  const img = (await query(`DELETE FROM product_images WHERE id = $1 RETURNING public_id`, [iid])).rows[0];
  await query(`UPDATE products SET updated_at = now() WHERE id = $1`, [pid]);
  await cloudinary.deleteImage(img?.public_id);
  res.json({ data: await cat.loadProduct(pid) });
});

// Makes this photo the first one (the cover) and keeps the rest in their order.
const imageCover = wrap(async (req, res) => {
  const pid = uuid(req.params.id), iid = uuid(req.params.imageId);
  const ids = (await query(`SELECT id FROM product_images WHERE product_id = $1 ORDER BY sort_order, created_at`, [pid])).rows.map((r) => r.id);
  const order = [iid, ...ids.filter((x) => x !== iid)];
  for (const [i, id] of order.entries()) await query(`UPDATE product_images SET sort_order = $2 WHERE id = $1`, [id, i]);
  res.json({ data: await cat.loadProduct(pid) });
});

// ---- lifecycle (sellers can't publish; the team does)
const RULES = { submit: ["draft", "pending_review"], withdraw: ["pending_review", "draft"], hide: ["published", "archived"], restore: ["archived", "draft"] };
const VERB = { submit: "submitted", withdraw: "withdrawn", hide: "hidden", restore: "restored" };
const transition = wrap(async (req, res) => {
  const pid = uuid(req.params.id);
  const { action } = z.object({ action: z.enum(["submit", "withdraw", "hide", "restore"]) }).parse(req.body);
  const p = await cat.loadProduct(pid);
  const [from, to] = RULES[action];
  if (p.status !== from) throw new HttpError(409, `This product is ${p.status.replace("_", " ")}, so it can't be ${VERB[action]}.`);
  if (action === "submit") {
    if (!req.user.emailVerified) throw new HttpError(403, "Please confirm your email address before submitting products. We sent you a link when you signed up.", "email_unverified");
    if (!p.categoryId) throw new HttpError(400, "Choose a category before submitting.");
    if (!p.variants.some((v) => v.active)) throw new HttpError(400, "Add at least one active option with a price before submitting.");
    if (!p.images.length) throw new HttpError(400, "Add at least one photo before submitting.");
  }
  await query(`UPDATE products SET status = $2, featured = CASE WHEN $2 = 'published' THEN featured ELSE false END, review_note = CASE WHEN $2 = 'pending_review' THEN NULL ELSE review_note END, updated_at = now() WHERE id = $1`, [pid, to]);
  const out = await cat.loadProduct(pid);
  if (action === "submit") notify.productSubmitted(out, mailOut(req.seller));
  res.json({ data: out });
});

// ---- stock
const stockList = wrap(async (req, res) => {
  const low = req.query.low === "1";
  const { rows } = await query(
    `SELECT v.*, p.name AS product_name, p.status AS product_status, p.id AS pid FROM product_variants v JOIN products p ON p.id = v.product_id
      WHERE p.seller_id = $1 AND p.status <> 'archived' AND v.active ${low ? "AND v.track_stock AND v.stock <= v.low_stock_threshold" : ""}
      ORDER BY (v.track_stock AND v.stock <= v.low_stock_threshold) DESC, v.stock, lower(p.name) LIMIT 500`, [req.seller.id]);
  res.json({ data: rows.map((r) => ({ ...cat.variantOut(r), productName: r.product_name, productStatus: r.product_status })) });
});

// Set the count (after a stock-take) or add/remove units (a delivery arrived, something was damaged).
const adjustBody = z.object({ mode: z.enum(["set", "add"]), quantity: z.number().int().min(-1_000_000).max(1_000_000), note: z.string().trim().max(200).optional() });
const stockAdjust = wrap(async (req, res) => {
  const vid = uuid(req.params.variantId), pid = uuid(req.params.id);
  const b = adjustBody.parse(req.body);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cur = (await client.query(`SELECT stock FROM product_variants WHERE id = $1 FOR UPDATE`, [vid])).rows[0];
    const next = b.mode === "set" ? b.quantity : cur.stock + b.quantity;
    if (next < 0) throw new HttpError(400, `That would leave ${next} in stock. Stock can't go below zero.`);
    if (next > 1_000_000) throw new HttpError(400, "That's too many units.");
    await client.query(`UPDATE product_variants SET stock = $2, updated_at = now() WHERE id = $1`, [vid, next]);
    if (next !== cur.stock) await client.query(`INSERT INTO stock_movements (variant_id, delta, stock_after, reason, note, actor_id) VALUES ($1,$2,$3,$4,$5,$6)`, [vid, next - cur.stock, next, b.mode === "set" ? "stock_take" : "adjustment", b.note ?? null, req.user.id]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  res.json({ data: await cat.loadProduct(pid) });
});

module.exports = { ownProduct, ownVariant, ownImage, notInReview, list, get, categories, create, update, remove, variantCreate, variantUpdate, variantRemove, imageAdd, imageRemove, imageCover, transition, stockList, stockAdjust };
