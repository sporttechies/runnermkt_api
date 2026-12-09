// Categories and product moderation for admins.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { uniqueSlug } = require("../../shared/slug");
const cloudinary = require("../../shared/cloudinary");
const { checkImageDataUrl } = require("../../shared/image-upload");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");
const { opt, clearable, mailOut } = require("../seller/shape");
const cat = require("../catalogue/shared");
const { wrap, uuid, int } = require("./util");

// ---- categories
const CAT_SQL = `SELECT c.*, (SELECT count(*)::int FROM products p WHERE p.category_id = c.id) AS product_count FROM categories c`;
const catOut = (c) => ({ id: c.id, slug: c.slug, name: c.name, description: c.description, imageUrl: c.image_url, sortOrder: c.sort_order, active: c.active, productCount: c.product_count });

const categoryList = wrap(async (_req, res) => {
  const { rows } = await query(`${CAT_SQL} ORDER BY c.sort_order, lower(c.name)`);
  res.json({ data: rows.map(catOut) });
});

const catBody = z.object({
  name: z.string().trim().min(2, "Enter the category name").max(80),
  description: clearable(500),
  sortOrder: z.number().int().min(0).max(10000),
  active: z.boolean(),
  imageDataUrl: z.string().max(3_000_000).optional(),
  removeImage: z.boolean().optional(),
});
async function image(b) {
  if (!b.imageDataUrl) return null;
  checkImageDataUrl(b.imageDataUrl, { maxBytes: 2 * 1024 * 1024, label: "Category picture" });
  return cloudinary.uploadImage(b.imageDataUrl, "categories");
}

const categoryCreate = wrap(async (req, res) => {
  const b = catBody.parse({ sortOrder: 0, active: true, ...req.body });
  if ((await query(`SELECT 1 FROM categories WHERE lower(name) = lower($1)`, [b.name])).rows.length) throw new HttpError(409, "There is already a category with that name.");
  const up = await image(b);
  const slug = await uniqueSlug("categories", b.name);
  const { rows } = await query(`INSERT INTO categories (slug, name, description, image_url, sort_order, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [slug, b.name, b.description ?? null, up?.url ?? null, b.sortOrder, b.active]);
  await audit.record(req, { action: "category.created", summary: `Added category ${b.name}`, entityType: "category", entityId: rows[0].id });
  res.status(201).json({ data: catOut((await query(`${CAT_SQL} WHERE c.id = $1`, [rows[0].id])).rows[0]) });
});

const categoryUpdate = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = catBody.partial().parse(req.body);
  const cur = (await query(`SELECT * FROM categories WHERE id = $1`, [id])).rows[0];
  if (!cur) throw new HttpError(404, "Category not found");
  if (b.name && (await query(`SELECT 1 FROM categories WHERE lower(name) = lower($1) AND id <> $2`, [b.name, id])).rows.length) throw new HttpError(409, "There is already a category with that name.");
  const sets = [], vals = [id];
  for (const [k, col] of Object.entries({ name: "name", description: "description", sortOrder: "sort_order", active: "active" })) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  const up = await image(b);
  if (up) { vals.push(up.url); sets.push(`image_url = $${vals.length}`); }
  else if (b.removeImage) sets.push("image_url = NULL");
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE categories SET ${sets.join(", ")} WHERE id = $1`, vals);
  res.json({ data: catOut((await query(`${CAT_SQL} WHERE c.id = $1`, [id])).rows[0]) });
});

const categoryDelete = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const c = (await query(`${CAT_SQL} WHERE c.id = $1`, [id])).rows[0];
  if (!c) throw new HttpError(404, "Category not found");
  if (c.product_count > 0) throw new HttpError(409, `${c.product_count} product${c.product_count === 1 ? " is" : "s are"} in this category. Switch it off instead, or move the products first.`);
  await query(`DELETE FROM categories WHERE id = $1`, [id]);
  await audit.record(req, { action: "category.deleted", summary: `Deleted category ${c.name}`, entityType: "category", entityId: id });
  res.json({ ok: true });
});

// ---- products
const productList = wrap(async (req, res) => {
  const where = [], vals = [];
  const status = String(req.query.status || "");
  if (["draft", "pending_review", "published", "archived"].includes(status)) { vals.push(status); where.push(`p.status = $${vals.length}`); }
  for (const [param, col] of [["seller", "p.seller_id"], ["category", "p.category_id"]]) {
    const v = String(req.query[param] || "");
    if (/^[0-9a-f-]{36}$/i.test(v)) { vals.push(v); where.push(`${col} = $${vals.length}`); }
  }
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { vals.push(`%${q}%`); where.push(`(p.name ILIKE $${vals.length} OR p.brand ILIKE $${vals.length} OR s.name ILIKE $${vals.length})`); }
  const limit = int(req.query.limit, 50, 1, 100), offset = int(req.query.offset, 0, 0, 1e6);
  const [data, total, counts] = await Promise.all([
    // Products waiting for review come first, oldest first, so nothing sits in the queue.
    cat.listProducts({ where, vals, limit, offset, order: "(p.status = 'pending_review') DESC, CASE WHEN p.status = 'pending_review' THEN p.updated_at END ASC, p.updated_at DESC" }),
    query(`SELECT count(*)::int AS n FROM products p JOIN sellers s ON s.id = p.seller_id ${where.length ? "WHERE " + where.join(" AND ") : ""}`, vals),
    query(`SELECT status, count(*)::int AS n FROM products GROUP BY status`),
  ]);
  res.json({ total: total.rows[0].n, data, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});
const productGet = wrap(async (req, res) => res.json({ data: await cat.loadProduct(uuid(req.params.id)) }));

// publish: pending_review -> published. send_back: pending_review -> draft. unpublish: published -> archived. feature/unfeature: published only.
const MOVES = { publish: [["pending_review"], "published", "published"], send_back: [["pending_review"], "draft", "sent_back"], unpublish: [["published"], "archived", "unpublished"] };
const reviewBody = z.object({ action: z.enum(["publish", "send_back", "unpublish"]), note: opt(1000) });
const review = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = reviewBody.parse(req.body);
  const [from, to, outcome] = MOVES[b.action];
  if (b.action !== "publish" && !b.note) throw new HttpError(400, b.action === "send_back" ? "Tell the seller what to fix." : "Tell the seller why the product is being taken down.");
  const p = await cat.loadProduct(id);
  if (!from.includes(p.status)) throw new HttpError(409, `This product is ${p.status.replace("_", " ")}, so you can't ${b.action.replace("_", " ")} it.`);
  if (b.action === "publish" && p.seller.status !== "approved") throw new HttpError(409, "The seller isn't approved, so their products can't go live.");
  await query(
    `UPDATE products SET status = $2, review_note = $3, featured = CASE WHEN $2 = 'published' THEN featured ELSE false END,
            published_at = CASE WHEN $2 = 'published' THEN COALESCE(published_at, now()) ELSE published_at END, updated_at = now() WHERE id = $1`,
    [id, to, b.note ?? null]);
  const next = await cat.loadProduct(id);
  const seller = (await query(`SELECT * FROM sellers WHERE id = $1`, [p.seller.id])).rows[0];
  notify.productReviewed(next, mailOut(seller), outcome, b.note ?? null);
  await audit.record(req, { action: `product.${outcome}`, summary: `${{ published: "Published", sent_back: "Sent back", unpublished: "Took down" }[outcome]} ${p.name} (${p.seller.name})`, entityType: "product", entityId: id, meta: { note: b.note ?? null } });
  res.json({ data: next });
});

const adjustBody = z.object({ featured: z.boolean(), categoryId: z.uuid().nullable() }).partial();
const productUpdate = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = adjustBody.parse(req.body);
  const p = await cat.loadProduct(id);
  if (b.featured && p.status !== "published") throw new HttpError(409, "Only live products can be featured.");
  if (b.categoryId && !(await query(`SELECT 1 FROM categories WHERE id = $1`, [b.categoryId])).rows.length) throw new HttpError(400, "Choose one of the listed categories");
  const sets = [], vals = [id];
  if (b.featured !== undefined) { vals.push(b.featured); sets.push(`featured = $${vals.length}`); }
  if (b.categoryId !== undefined) { vals.push(b.categoryId); sets.push(`category_id = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE products SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  if (b.featured !== undefined && b.featured !== p.featured) await audit.record(req, { action: b.featured ? "product.featured" : "product.unfeatured", summary: `${b.featured ? "Featured" : "Unfeatured"} ${p.name}`, entityType: "product", entityId: id });
  res.json({ data: await cat.loadProduct(id) });
});

module.exports = { categoryList, categoryCreate, categoryUpdate, categoryDelete, productList, productGet, review, productUpdate };
