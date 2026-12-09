// Product shapes and validation shared by the seller app and the admin console.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt, clearable } = require("../seller/shape");

const CURRENCIES = ["KES", "USD", "EUR", "GBP", "UGX", "TZS", "ZAR"];

const productBody = z.object({
  name: z.string().trim().min(2, "Enter the product name").max(160),
  categoryId: z.preprocess((v) => (v === "" ? null : v), z.uuid("Choose a category").nullable()),
  summary: clearable(300),
  description: clearable(5000),
  brand: clearable(80),
  currency: z.enum(CURRENCIES),
  tags: z.array(z.string().trim().min(1).max(30)).max(10),
});

const priceField = (label) => z.number({ error: `Enter the ${label}` }).int(`The ${label} must be a whole number of cents`).min(1, `The ${label} must be more than zero`).max(100_000_000);
const variantBody = z.object({
  label: z.string().trim().min(1, "Name this option, for example “Black / M”").max(80),
  sku: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : v), z.string().trim().max(40).nullable()),
  priceCents: priceField("price"),
  compareAtCents: z.preprocess((v) => (v === "" ? null : v), priceField("compare-at price").nullable()),
  stock: z.number().int().min(0, "Stock can't be negative").max(1_000_000),
  trackStock: z.boolean(),
  lowStockThreshold: z.number().int().min(0).max(100_000),
  active: z.boolean(),
}).refine((v) => v.compareAtCents == null || v.compareAtCents > v.priceCents, { message: "The compare-at price must be higher than the price", path: ["compareAtCents"] });
const VARIANT_DEFAULTS = { sku: null, compareAtCents: null, stock: 0, trackStock: true, lowStockThreshold: 5, active: true };

const variantOut = (v) => ({
  id: v.id, productId: v.product_id, sku: v.sku, label: v.label, priceCents: v.price_cents, compareAtCents: v.compare_at_cents,
  stock: v.stock, trackStock: v.track_stock, lowStockThreshold: v.low_stock_threshold, active: v.active, sortOrder: v.sort_order,
  lowStock: v.track_stock && v.stock <= v.low_stock_threshold,
});
const imageOut = (i) => ({ id: i.id, url: i.url, alt: i.alt, sortOrder: i.sort_order });

const productOut = (p, variants = [], images = []) => ({
  id: p.id, slug: p.slug, name: p.name, categoryId: p.category_id, categoryName: p.category_name ?? null, summary: p.summary, description: p.description,
  brand: p.brand, currency: p.currency, tags: p.tags, featured: p.featured, status: p.status, reviewNote: p.review_note, publishedAt: p.published_at,
  createdAt: p.created_at, updatedAt: p.updated_at,
  seller: { id: p.seller_id, name: p.seller_name, status: p.seller_status },
  variants: variants.map(variantOut), images: images.map(imageOut),
  priceFromCents: variants.filter((v) => v.active).reduce((m, v) => Math.min(m, v.price_cents), Infinity),
});

const PRODUCT_SQL = `SELECT p.*, c.name AS category_name, s.name AS seller_name, s.status AS seller_status
  FROM products p LEFT JOIN categories c ON c.id = p.category_id JOIN sellers s ON s.id = p.seller_id`;

async function loadProduct(id) {
  const p = (await query(`${PRODUCT_SQL} WHERE p.id = $1`, [id])).rows[0];
  if (!p) throw new HttpError(404, "Product not found");
  const [variants, images] = await Promise.all([
    query(`SELECT * FROM product_variants WHERE product_id = $1 ORDER BY sort_order, created_at`, [id]),
    query(`SELECT * FROM product_images WHERE product_id = $1 ORDER BY sort_order, created_at`, [id]),
  ]);
  const out = productOut(p, variants.rows, images.rows);
  if (out.priceFromCents === Infinity) out.priceFromCents = null;
  return out;
}

/** Adds the first photo, price-from and counts to a list of products without loading everything for each. */
async function listProducts({ where = [], vals = [], limit = 100, offset = 0, order = "p.updated_at DESC, p.id" }) {
  const rows = (await query(
    `SELECT p.*, c.name AS category_name, s.name AS seller_name, s.status AS seller_status,
       (SELECT url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS image_url,
       (SELECT min(price_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active) AS price_from,
       (SELECT count(*)::int FROM product_variants v WHERE v.product_id = p.id) AS variant_count,
       (SELECT coalesce(sum(stock) FILTER (WHERE track_stock), 0)::int FROM product_variants v WHERE v.product_id = p.id AND v.active) AS stock_total
     FROM products p LEFT JOIN categories c ON c.id = p.category_id JOIN sellers s ON s.id = p.seller_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, vals)).rows;
  return rows.map((p) => ({ ...productOut(p), variants: undefined, images: undefined, imageUrl: p.image_url, priceFromCents: p.price_from, variantCount: p.variant_count, stockTotal: p.stock_total }));
}

module.exports = { CURRENCIES, productBody, variantBody, VARIANT_DEFAULTS, variantOut, imageOut, productOut, loadProduct, listProducts, PRODUCT_SQL, opt };
