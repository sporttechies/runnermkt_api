// Coupons, returns and review moderation for the RunnerMKT team.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid, int } = require("./util");
const { couponOut, normalise } = require("../orders/coupons");
const { applyReturnAction, listReturns } = require("../orders/returns");

const date = z.preprocess((v) => (v === "" || v == null ? null : v), z.coerce.date().nullable());
const intOrNull = (max) => z.preprocess((v) => (v === "" || v == null ? null : v), z.coerce.number().int().min(1).max(max).nullable());
const couponBody = z.object({
  code: z.string().trim().min(3, "Use at least 3 characters").max(30).transform(normalise).refine((c) => /^[A-Z0-9_-]+$/.test(c), "Use letters, numbers, - or _ only"),
  description: opt(120),
  kind: z.enum(["percent", "fixed"]),
  value: z.coerce.number().int().min(1, "Enter an amount").max(100000000),
  minSubtotalCents: z.coerce.number().int().min(0).max(1000000000).default(0),
  maxDiscountCents: intOrNull(1000000000),
  maxUses: intOrNull(10000000),
  oncePerCustomer: z.boolean().default(true),
  startsAt: date, expiresAt: date, active: z.boolean().default(true),
}).refine((v) => v.kind !== "percent" || v.value <= 100, { message: "A percentage can't be over 100", path: ["value"] })
  .refine((v) => !v.startsAt || !v.expiresAt || v.expiresAt > v.startsAt, { message: "The end must be after the start", path: ["expiresAt"] });

const COLS = ["code", "description", "kind", "value", "min_subtotal_cents", "max_discount_cents", "max_uses", "once_per_customer", "starts_at", "expires_at", "active"];
const vals = (b) => [b.code, b.description ?? null, b.kind, b.value, b.minSubtotalCents, b.maxDiscountCents, b.maxUses, b.oncePerCustomer, b.startsAt, b.expiresAt, b.active];

const couponList = wrap(async (_req, res) => res.json({ data: (await query(`SELECT * FROM coupons ORDER BY created_at DESC`)).rows.map(couponOut) }));
const couponCreate = wrap(async (req, res) => {
  const b = couponBody.parse(req.body);
  try {
    const c = (await query(`INSERT INTO coupons (${COLS.join(",")}) VALUES (${COLS.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`, vals(b))).rows[0];
    res.status(201).json({ data: couponOut(c) });
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "A coupon with that code already exists.");
    throw e;
  }
});
const couponUpdate = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const cur = (await query(`SELECT * FROM coupons WHERE id = $1`, [id])).rows[0];
  if (!cur) throw new HttpError(404, "Coupon not found");
  const b = couponBody.parse({ ...couponOut(cur), minSubtotalCents: cur.min_subtotal_cents, ...req.body });
  try {
    const c = (await query(`UPDATE coupons SET ${COLS.map((c, i) => `${c} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`, [id, ...vals(b)])).rows[0];
    res.json({ data: couponOut(c) });
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "A coupon with that code already exists.");
    throw e;
  }
});
const couponDelete = wrap(async (req, res) => {
  const c = (await query(`SELECT used_count FROM coupons WHERE id = $1`, [uuid(req.params.id)])).rows[0];
  if (!c) throw new HttpError(404, "Coupon not found");
  if (c.used_count > 0) throw new HttpError(409, "This coupon has been used, so it can't be deleted. Switch it off instead.");
  await query(`DELETE FROM coupons WHERE id = $1`, [req.params.id]);
  res.json({ ok: true });
});

const returnList = wrap(async (req, res) => {
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const r = await listReturns({ status: req.query.status, limit, offset: (page - 1) * limit });
  res.json({ total: r.total, page, pages: Math.max(1, Math.ceil(r.total / limit)), data: r.data });
});
const returnTransition = wrap(async (req, res) => {
  const done = await applyReturnAction({ returnId: uuid(req.params.id), sellerId: null, input: req.body, actorId: req.user.id });
  notify.returnStatusChanged(done.returnId, done.status);
  res.json({ ok: true, status: done.status });
});

const reviewList = wrap(async (req, res) => {
  const where = [], v = [];
  if (["published", "hidden"].includes(req.query.status)) { v.push(req.query.status); where.push(`r.status = $${v.length}`); }
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query(`SELECT count(*)::int AS n FROM reviews r ${w}`, v)).rows[0].n;
  const rows = (await query(`SELECT r.*, p.name AS product_name, s.name AS seller_name, o.number FROM reviews r JOIN products p ON p.id = r.product_id JOIN sellers s ON s.id = r.seller_id JOIN orders o ON o.id = r.order_id ${w} ORDER BY r.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, v)).rows;
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map((r) => ({
    id: r.id, productName: r.product_name, sellerName: r.seller_name, orderNumber: r.number, author: r.author_name, rating: r.rating, title: r.title, body: r.body, status: r.status, reply: r.seller_reply, createdAt: r.created_at })) });
});
const reviewStatus = wrap(async (req, res) => {
  const b = z.object({ status: z.enum(["published", "hidden"]) }).parse(req.body);
  const r = await query(`UPDATE reviews SET status = $2 WHERE id = $1 RETURNING id`, [uuid(req.params.id), b.status]);
  if (!r.rowCount) throw new HttpError(404, "Review not found");
  res.json({ ok: true });
});

module.exports = { couponList, couponCreate, couponUpdate, couponDelete, returnList, returnTransition, reviewList, reviewStatus };
