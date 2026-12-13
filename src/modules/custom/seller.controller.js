// Sellers: the custom pieces RunnerMKT has asked them to make. They see the brief, never the customer's contact details.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");
const s = require("./shared");

const MINE = `${s.SQL} WHERE r.seller_id = $1 AND r.status IN ('with_seller','quoted','confirmed','in_progress','ready','completed')`;
const list = wrap(async (req, res) => {
  const { rows } = await query(`${MINE} ORDER BY CASE r.status WHEN 'with_seller' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'quoted' THEN 3 WHEN 'ready' THEN 4 ELSE 5 END, r.assigned_at DESC NULLS LAST LIMIT 200`, [req.seller.id]);
  res.json({ data: rows.map(s.sellerOut) });
});
const get = wrap(async (req, res) => {
  const r = (await query(`${MINE} AND r.id = $2`, [req.seller.id, uuid(req.params.id)])).rows[0];
  if (!r) throw new HttpError(404, "Request not found");
  res.json({ data: s.sellerOut(r) });
});

const actBody = z.object({
  action: z.enum(["quote", "start", "ready", "decline"]),
  note: opt(500),
  priceCents: z.number().int().min(100, "Enter your price for making it").max(100_000_000).optional(),
  days: z.number().int().min(1).max(90).optional(),
});
const act = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = actBody.parse(req.body);
  const r = (await query(`${MINE} AND r.id = $2`, [req.seller.id, id])).rows[0];
  if (!r) throw new HttpError(404, "Request not found");

  if (b.action === "decline") {
    if (!["with_seller", "quoted", "confirmed", "in_progress"].includes(r.status)) throw new HttpError(409, "This request can no longer be declined.");
    if (!b.note) throw new HttpError(400, "Tell us why you cannot make it, so we can find another seller.");
    await query(`UPDATE custom_requests SET status = 'contacted', seller_id = NULL, seller_price_cents = NULL, seller_days = NULL, quoted_at = NULL, seller_note = $2, updated_at = now() WHERE id = $1`, [id, `${req.seller.name} declined: ${b.note}`]);
    notify.customRequestDeclined(await s.find(id), req.seller, b.note);
    return res.json({ data: null });
  }
  if (b.action === "quote") {
    if (!["with_seller", "quoted"].includes(r.status)) throw new HttpError(409, "This request is already confirmed, so the price can no longer change.");
    if (!b.priceCents) throw new HttpError(400, "Enter your price for making it.");
    if (!b.days) throw new HttpError(400, "Enter how many days you need.");
    await query(`UPDATE custom_requests SET status = 'quoted', seller_price_cents = $2, seller_days = $3, seller_note = COALESCE($4, seller_note), quoted_at = now(), updated_at = now() WHERE id = $1`, [id, b.priceCents, b.days, b.note ?? null]);
    const next = await s.find(id);
    notify.customRequestUpdated(next, { by: "seller" });
    return res.json({ data: s.sellerOut(next) });
  }
  const [from, to] = b.action === "start" ? ["confirmed", "in_progress"] : ["in_progress", "ready"];
  if (r.status !== from) throw new HttpError(409, b.action === "start" ? (["with_seller", "quoted"].includes(r.status) ? "Wait for RunnerMKT to confirm the price with the customer, then you can start." : "This request has already been started.") : "Start the request before marking it ready.");
  await query(`UPDATE custom_requests SET status = $2, seller_note = COALESCE($3, seller_note), updated_at = now() WHERE id = $1`, [id, to, b.note ?? null]);
  const next = await s.find(id);
  notify.customRequestUpdated(next, { by: "seller" });
  res.json({ data: s.sellerOut(next) });
});

module.exports = { list, get, act };
