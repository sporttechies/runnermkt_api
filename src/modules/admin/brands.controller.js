// Brands for the home page: name, round picture, order, on/off.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { uniqueSlug } = require("../../shared/slug");
const cloudinary = require("../../shared/cloudinary");
const { checkImageDataUrl } = require("../../shared/image-upload");
const audit = require("../../shared/audit");
const { wrap, uuid } = require("./util");

const SQL = `SELECT b.*, (SELECT count(*)::int FROM products p WHERE lower(p.brand) = lower(b.name)) AS product_count FROM brands b`;
const out = (b) => ({ id: b.id, slug: b.slug, name: b.name, imageUrl: b.image_url, sortOrder: b.sort_order, active: b.active, productCount: b.product_count });

const body = z.object({
  name: z.string().trim().min(2, "Enter the brand name").max(60),
  sortOrder: z.number().int().min(0).max(10000),
  active: z.boolean(),
  imageDataUrl: z.string().max(3_000_000).optional(),
  removeImage: z.boolean().optional(),
});
async function image(b) {
  if (!b.imageDataUrl) return null;
  checkImageDataUrl(b.imageDataUrl, { maxBytes: 2 * 1024 * 1024, label: "Brand picture" });
  return cloudinary.uploadImage(b.imageDataUrl, "brands");
}
const taken = async (name, exceptId) => (await query(`SELECT 1 FROM brands WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)`, [name, exceptId ?? null])).rows.length > 0;

const list = wrap(async (_req, res) => {
  res.json({ data: (await query(`${SQL} ORDER BY b.sort_order, lower(b.name)`)).rows.map(out) });
});

const create = wrap(async (req, res) => {
  const b = body.parse({ sortOrder: 0, active: true, ...req.body });
  if (await taken(b.name)) throw new HttpError(409, "There is already a brand with that name.");
  const up = await image(b);
  const slug = await uniqueSlug("brands", b.name);
  const { rows } = await query(`INSERT INTO brands (slug, name, image_url, sort_order, active) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [slug, b.name, up?.url ?? null, b.sortOrder, b.active]);
  await audit.record(req, { action: "brand.created", summary: `Added brand ${b.name}`, entityType: "brand", entityId: rows[0].id });
  res.status(201).json({ data: out((await query(`${SQL} WHERE b.id = $1`, [rows[0].id])).rows[0]) });
});

const update = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = body.partial().parse(req.body);
  if (!(await query(`SELECT 1 FROM brands WHERE id = $1`, [id])).rows.length) throw new HttpError(404, "Brand not found");
  if (b.name && (await taken(b.name, id))) throw new HttpError(409, "There is already a brand with that name.");
  const sets = [], vals = [id];
  for (const [k, col] of Object.entries({ name: "name", sortOrder: "sort_order", active: "active" })) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  const up = await image(b);
  if (up) { vals.push(up.url); sets.push(`image_url = $${vals.length}`); }
  else if (b.removeImage) sets.push("image_url = NULL");
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE brands SET ${sets.join(", ")} WHERE id = $1`, vals);
  await audit.record(req, { action: "brand.updated", summary: `Updated brand ${b.name ?? ""}`.trim(), entityType: "brand", entityId: id });
  res.json({ data: out((await query(`${SQL} WHERE b.id = $1`, [id])).rows[0]) });
});

// Products keep their brand text, so deleting a brand only removes it from the home page.
const remove = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const r = await query(`DELETE FROM brands WHERE id = $1 RETURNING name`, [id]);
  if (!r.rows[0]) throw new HttpError(404, "Brand not found");
  await audit.record(req, { action: "brand.deleted", summary: `Deleted brand ${r.rows[0].name}`, entityType: "brand", entityId: id });
  res.json({ ok: true });
});

module.exports = { list, create, update, remove };
