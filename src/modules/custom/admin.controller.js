// Staff: the inbox of custom requests. Translate the brief, assign a seller, set the days, keep the customer informed.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const audit = require("../../shared/audit");
const notify = require("../../shared/mail/notify");
const { opt, clearable } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");
const s = require("./shared");

const list = wrap(async (req, res) => {
  const status = s.STATUSES.includes(req.query.status) ? req.query.status : null;
  const q = String(req.query.q || "").trim().slice(0, 80);
  const [rows, counts] = await Promise.all([
    query(`${s.SQL} WHERE ($1::text IS NULL OR r.status = $1) AND ($2 = '' OR r.number ILIKE '%' || $2 || '%' OR r.contact_name ILIKE '%' || $2 || '%' OR r.contact_email ILIKE '%' || $2 || '%')
           ORDER BY (r.status = 'new') DESC, r.created_at DESC LIMIT 200`, [status, q]),
    query(`SELECT status, count(*)::int AS n FROM custom_requests GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map(s.adminOut), counts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) });
});

const sellers = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT id, name FROM sellers WHERE status = 'approved' ORDER BY lower(name)`);
  res.json({ data: rows });
});

const get = wrap(async (req, res) => {
  const r = await s.find(uuid(req.params.id));
  if (!r) throw new HttpError(404, "Request not found");
  res.json({ data: s.adminOut(r) });
});

const patchBody = z.object({
  englishBrief: clearable(3000), adminNote: clearable(2000),
  priceCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  estimatedDays: z.number().int().min(1).max(90).optional(),
  sellerId: z.string().uuid().nullable().optional(),
});

const patch = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = patchBody.parse(req.body);
  const cur = await s.find(id);
  if (!cur) throw new HttpError(404, "Request not found");
  const sets = [], vals = [id];
  const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (b.englishBrief !== undefined) set("english_brief", b.englishBrief);
  if (b.adminNote !== undefined) set("admin_note", b.adminNote);
  if (b.priceCents !== undefined) set("price_cents", b.priceCents);
  if (b.estimatedDays !== undefined) set("estimated_days", b.estimatedDays);
  let reassigned = false;
  if (b.sellerId !== undefined && b.sellerId !== cur.seller_id) {
    if (b.sellerId) {
      const ok = (await query(`SELECT 1 FROM sellers WHERE id = $1 AND status = 'approved'`, [b.sellerId])).rows.length;
      if (!ok) throw new HttpError(400, "Choose an approved seller");
    }
    set("seller_id", b.sellerId); set("seller_note", null); sets.push("seller_price_cents = NULL", "seller_days = NULL", "quoted_at = NULL");
    if (b.sellerId) { sets.push("assigned_at = now()"); reassigned = ["with_seller", "quoted", "confirmed", "in_progress", "ready"].includes(cur.status); if (reassigned) set("status", "with_seller"); }
  }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE custom_requests SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  const next = await s.find(id);
  await audit.record(req, { action: "custom_request.updated", summary: `Updated custom request ${cur.number}`, entityType: "custom_request", entityId: id });
  if (reassigned && next.seller_id) notify.customRequestAssigned(next);
  res.json({ data: s.adminOut(next) });
});

const statusBody = z.object({ status: z.enum(s.STATUSES), message: opt(1000) });
const setStatus = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = statusBody.parse(req.body);
  const cur = await s.find(id);
  if (!cur) throw new HttpError(404, "Request not found");
  if (b.status === "with_seller" && !cur.seller_id) throw new HttpError(400, "Choose a seller first, then send it to them.");
  if (b.status === "contacted" && !b.message && cur.status !== "new") throw new HttpError(400, "Add the message you sent or want to send the customer.");
  if (b.status === "confirmed") {
    if (!cur.seller_id) throw new HttpError(400, "Choose a seller first.");
    if (cur.price_cents == null) throw new HttpError(400, "Save the price you are quoting the customer first.");
  }
  const vals = [id, b.status, b.message ?? null];
  await query(`UPDATE custom_requests SET status = $2, message_to_customer = COALESCE($3, message_to_customer)${b.status === "with_seller" ? ", assigned_at = now()" : ""}, updated_at = now() WHERE id = $1`, vals);
  const next = await s.find(id);
  await audit.record(req, { action: "custom_request.status", summary: `Custom request ${cur.number}: ${cur.status} to ${b.status}`, entityType: "custom_request", entityId: id });
  if (b.status !== cur.status || b.message) notify.customRequestUpdated(next, { message: b.message, by: "staff" });
  if (b.status === "with_seller" && cur.status !== "with_seller") notify.customRequestAssigned(next);
  if (b.status === "confirmed" && cur.status !== "confirmed") notify.customRequestConfirmed(next);
  res.json({ data: s.adminOut(next) });
});

module.exports = { list, sellers, get, patch, setStatus };
