// The store's read-only catalogue (mounted at /api/public). No sign-in.
// A product is visible only when it is published, its seller is approved and signed-in-able, and it has an active option.
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { wrap, int } = require("../admin/util");
const { cartBody, loadLines, summarise, loadPoint, pointOut } = require("../orders/shared");
const coupons = require("../orders/coupons");
const { reviewOut } = require("../orders/reviews");

const VISIBLE = `p.status = 'published' AND s.status = 'approved' AND a.account_status = 'active'
  AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.active)`;
const FROM = `FROM products p JOIN sellers s ON s.id = p.seller_id JOIN auth_accounts a ON a.id = s.account_id LEFT JOIN categories c ON c.id = p.category_id`;

// Same rule for every list and the detail page: out of stock means every active option is counted and at zero.
const AVAIL = `EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.active AND (NOT v.track_stock OR v.stock > 0))`;
const CARD_COLS = `p.id, p.slug, p.name, p.brand, p.summary, p.currency, p.featured, p.published_at,
  s.name AS seller_name, s.slug AS seller_slug, s.is_official AS seller_official, s.is_verified AS seller_verified, c.name AS category_name, c.slug AS category_slug,
  (SELECT min(price_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active) AS price_from,
  (SELECT max(compare_at_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active AND compare_at_cents > price_cents) AS compare_at,
  (SELECT url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at LIMIT 1) AS image_url,
  (SELECT url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.created_at OFFSET 1 LIMIT 1) AS image_url_2,
  (SELECT max(price_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active) AS price_to,
  (SELECT round(avg(r.rating)::numeric, 1) FROM reviews r WHERE r.product_id = p.id AND r.status = 'published') AS rating_avg,
  (SELECT count(*)::int FROM reviews r WHERE r.product_id = p.id AND r.status = 'published') AS rating_count,
  ${AVAIL} AS in_stock,
  (SELECT CASE WHEN count(*) = 1 AND bool_and(NOT v.track_stock OR v.stock > 0) THEN (array_agg(v.id::text))[1] END FROM product_variants v WHERE v.product_id = p.id AND v.active) AS quick_variant,
  (${AVAIL} AND NOT EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.active AND (NOT v.track_stock OR v.stock > v.low_stock_threshold))) AS low_stock`;

const card = (r) => ({
  id: r.id, slug: r.slug, name: r.name, brand: r.brand, summary: r.summary, currency: r.currency, featured: r.featured,
  priceFromCents: r.price_from, priceToCents: r.price_to, lowStock: r.low_stock, quickVariantId: r.quick_variant, compareAtCents: r.compare_at, ratingAvg: r.rating_avg == null ? null : Number(r.rating_avg), ratingCount: r.rating_count, imageUrl: r.image_url, hoverImageUrl: r.image_url_2, inStock: r.in_stock,
  seller: { name: r.seller_name, slug: r.seller_slug, official: !!r.seller_official, verified: !!r.seller_verified }, category: r.category_slug ? { name: r.category_name, slug: r.category_slug } : null,
});

const categories = wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT c.slug, c.name, c.description, c.image_url,
       (SELECT count(*)::int FROM products p JOIN sellers s ON s.id = p.seller_id JOIN auth_accounts a ON a.id = s.account_id WHERE p.category_id = c.id AND ${VISIBLE}) AS product_count
       FROM categories c WHERE c.active ORDER BY c.sort_order, lower(c.name)`);
  res.json({ data: rows.map((c) => ({ slug: c.slug, name: c.name, description: c.description, imageUrl: c.image_url, productCount: c.product_count })) });
});

const brands = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT b.slug, b.name, b.image_url, (SELECT count(*)::int FROM products p JOIN sellers s ON s.id = p.seller_id JOIN auth_accounts a ON a.id = s.account_id WHERE lower(p.brand) = lower(b.name) AND ${VISIBLE}) AS product_count FROM brands b WHERE b.active ORDER BY b.sort_order, lower(b.name)`);
  res.set("Cache-Control", "public, max-age=30");
  res.json({ data: rows.map((b) => ({ slug: b.slug, name: b.name, imageUrl: b.image_url, productCount: b.product_count })) });
});

const SORTS = {
  newest: "p.published_at DESC NULLS LAST, p.id",
  price_asc: "price_from ASC, p.id",
  price_desc: "price_from DESC, p.id",
  name: "lower(p.name), p.id",
};

const list = wrap(async (req, res) => {
  const where = [VISIBLE], vals = [];
  const p = (v) => (vals.push(v), `$${vals.length}`);
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { const l = p(`%${q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`(p.name ILIKE ${l} OR p.brand ILIKE ${l} OR p.summary ILIKE ${l} OR s.name ILIKE ${l} OR EXISTS (SELECT 1 FROM unnest(p.tags) t WHERE t ILIKE ${l}))`); }
  if (req.query.category) where.push(`c.slug = ${p(String(req.query.category).slice(0, 80))} AND c.active`);
  if (req.query.brand) where.push(`lower(p.brand) = (SELECT lower(name) FROM brands WHERE slug = ${p(String(req.query.brand).slice(0, 80))})`);
  if (req.query.seller) where.push(`s.slug = ${p(String(req.query.seller).slice(0, 80))}`);
  if (req.query.featured === "1") where.push("p.featured");
  if (req.query.inStock === "1") where.push(AVAIL);
  if (req.query.onSale === "1") where.push(`EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.active AND v.compare_at_cents > v.price_cents)`);
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",").filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 60);
    where.push(`p.id = ANY(${p(ids)}::uuid[])`);
  }
  const min = Number(req.query.min), max = Number(req.query.max);
  if (Number.isFinite(min) && req.query.min !== "" && min > 0) where.push(`(SELECT min(price_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active) >= ${p(Math.round(min * 100))}`);
  if (Number.isFinite(max) && req.query.max !== "" && max > 0) where.push(`(SELECT min(price_cents) FROM product_variants v WHERE v.product_id = p.id AND v.active) <= ${p(Math.round(max * 100))}`);
  const order = SORTS[String(req.query.sort)] || SORTS.newest;
  const limit = int(req.query.limit, 24, 1, 60), page = int(req.query.page, 1, 1, 1000);
  const total = (await query(`SELECT count(*)::int AS n ${FROM} WHERE ${where.join(" AND ")}`, vals)).rows[0].n;
  const rows = (await query(`SELECT ${CARD_COLS} ${FROM} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, vals)).rows;
  res.set("Cache-Control", "public, max-age=15");
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map(card) });
});

// Prices a cart held in the shopper's browser: current price, stock and delivery fees. Nothing is stored.
const safeLine = (l) => (l.gone && !l.name
  ? { variantId: l.variantId, quantity: l.quantity, gone: true }
  : { variantId: l.variantId, productId: l.productId, slug: l.slug, name: l.name, label: l.label, imageUrl: l.imageUrl, currency: l.currency, priceCents: l.priceCents, compareAtCents: l.compareAtCents,
      seller: { id: l.seller.id, slug: l.seller.slug, name: l.seller.name, verified: !!l.seller.verified }, gone: l.gone, available: l.available, quantity: l.quantity });
const cart = wrap(async (req, res) => {
  const b = cartBody.parse(req.body);
  const lines = await loadLines(b.items);
  const point = await loadPoint(b.deliveryPointId);
  const sum = await summarise(lines, point);
  let coupon = null, discountCents = 0;
  if (b.couponCode && b.couponCode.trim() && sum.subtotalCents > 0) {
    try {
      const r = await coupons.evaluate({ query }, b.couponCode, { subtotalCents: sum.subtotalCents, email: String(req.body.email || "").trim() || null });
      discountCents = r.discountCents;
      coupon = { code: r.coupon.code, description: r.coupon.description, discountCents };
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      coupon = { code: coupons.normalise(b.couponCode), error: e.message };
    }
  }
  res.json({
    coupon, discountCents,
    lines: lines.map(safeLine),
    groups: sum.groups.map((g) => ({ ...g, lines: g.lines.map(safeLine) })),
    deliveryPoint: point ? pointOut(point) : null,
    subtotalCents: sum.subtotalCents, shippingCents: sum.shippingCents, totalCents: sum.totalCents - discountCents, currency: sum.currencies[0] || "KES", mixedCurrencies: sum.currencies.length > 1,
  });
});

const home = wrap(async (_req, res) => {
  const run = (extra, order, n) => query(`SELECT ${CARD_COLS} ${FROM} WHERE ${VISIBLE} ${extra} ORDER BY ${order} LIMIT ${n}`);
  const [featured, newest] = await Promise.all([run("AND p.featured", "p.published_at DESC NULLS LAST", 8), run("", "p.published_at DESC NULLS LAST", 8)]);
  res.set("Cache-Control", "public, max-age=15");
  res.json({ featured: featured.rows.map(card), newest: newest.rows.map(card) });
});

const detail = wrap(async (req, res) => {
  const r = (await query(
    `SELECT ${CARD_COLS}, p.description, p.tags, p.category_id, s.id AS seller_id, s.description AS seller_description, s.city AS seller_city, s.country AS seller_country, s.logo_url AS seller_logo
       ${FROM} WHERE p.slug = $1 AND ${VISIBLE}`, [String(req.params.slug).slice(0, 120)])).rows[0];
  if (!r) throw new HttpError(404, "This product isn't available");
  const [variants, images, related] = await Promise.all([
    query(`SELECT id, label, price_cents, compare_at_cents, stock, track_stock, low_stock_threshold FROM product_variants WHERE product_id = $1 AND active ORDER BY sort_order, created_at`, [r.id]),
    query(`SELECT id, url, alt FROM product_images WHERE product_id = $1 ORDER BY sort_order, created_at`, [r.id]),
    r.category_id
      ? query(`SELECT ${CARD_COLS} ${FROM} WHERE ${VISIBLE} AND p.category_id = $1 AND p.id <> $2 ORDER BY p.featured DESC, p.published_at DESC NULLS LAST LIMIT 4`, [r.category_id, r.id])
      : { rows: [] },
  ]);
  const rv = await ratingSummary(r.id);
  res.set("Cache-Control", "public, max-age=15");
  res.json({
    data: {
      ...card(r), rating: rv.summary, reviews: rv.list, description: r.description, tags: r.tags,
      seller: { name: r.seller_name, slug: r.seller_slug, description: r.seller_description, city: r.seller_city, country: r.seller_country, logoUrl: r.seller_logo, official: !!r.seller_official, verified: !!r.seller_verified },
      images: images.rows.map((i) => ({ id: i.id, url: i.url, alt: i.alt })),
      // Exact counts stay private; the store only learns "available", "only a few left" or "sold out".
      variants: variants.rows.map((v) => {
        const available = !v.track_stock || v.stock > 0;
        return { id: v.id, label: v.label, priceCents: v.price_cents, compareAtCents: v.compare_at_cents > v.price_cents ? v.compare_at_cents : null, available, fewLeft: v.track_stock && v.stock > 0 && v.stock <= v.low_stock_threshold ? v.stock : null };
      }),
      related: related.rows.map(card),
    },
  });
});

async function ratingSummary(productId, limit = 10, offset = 0) {
  const [dist, list] = await Promise.all([
    query(`SELECT rating, count(*)::int AS n FROM reviews WHERE product_id = $1 AND status = 'published' GROUP BY rating`, [productId]),
    query(`SELECT * FROM reviews WHERE product_id = $1 AND status = 'published' ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`, [productId]),
  ]);
  const counts = [0, 0, 0, 0, 0];
  for (const d of dist.rows) counts[d.rating - 1] = d.n;
  const count = counts.reduce((a, b) => a + b, 0);
  const avg = count ? Math.round((counts.reduce((a, n, i) => a + n * (i + 1), 0) / count) * 10) / 10 : null;
  return { summary: { avg, count, counts }, list: list.rows.map(reviewOut) };
}
const reviews = wrap(async (req, res) => {
  const p = (await query(`SELECT p.id FROM products p JOIN sellers s ON s.id = p.seller_id JOIN auth_accounts a ON a.id = s.account_id WHERE p.slug = $1 AND ${VISIBLE}`, [String(req.params.slug).slice(0, 120)])).rows[0];
  if (!p) throw new HttpError(404, "This product isn't available");
  const page = int(req.query.page, 1, 1, 1000);
  const r = await ratingSummary(p.id, 10, (page - 1) * 10);
  res.set("Cache-Control", "public, max-age=15");
  res.json({ rating: r.summary, data: r.list, page, pages: Math.max(1, Math.ceil(r.summary.count / 10)) });
});

const seller = wrap(async (req, res) => {
  const s = (await query(
    `SELECT s.id, s.slug, s.name, s.description, s.logo_url, s.city, s.country, s.website_url, s.approved_at, s.is_official, s.is_verified
       FROM sellers s JOIN auth_accounts a ON a.id = s.account_id WHERE s.slug = $1 AND s.status = 'approved' AND a.account_status = 'active'`, [String(req.params.slug).slice(0, 120)])).rows[0];
  if (!s) throw new HttpError(404, "This seller isn't available");
  res.set("Cache-Control", "public, max-age=30");
  res.json({ data: { slug: s.slug, name: s.name, description: s.description, logoUrl: s.logo_url, city: s.city, country: s.country, websiteUrl: s.website_url, since: s.approved_at, official: !!s.is_official, verified: !!s.is_verified } });
});

const deliveryPoints = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT * FROM delivery_points WHERE active ORDER BY sort_order, name`);
  res.set("Cache-Control", "public, max-age=30");
  res.json({ data: rows.map(pointOut) });
});

module.exports = { brands, deliveryPoints, reviews, cart, categories, list, home, detail, seller };
