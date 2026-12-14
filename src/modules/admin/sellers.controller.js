// Seller applications and management for admins: review, approve, reject, suspend, commission and notes.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");
const { opt, clearable, urlField, clearableUrl, sellerOut, mailOut } = require("../seller/shape");
const { wrap, uuid } = require("./util");

const SQL = `SELECT s.*, a.account_status, a.email_verified_at, a.last_login_at FROM sellers s JOIN auth_accounts a ON a.id = s.account_id`;
const out = (s) => ({ ...sellerOut(s, { forAdmin: true }), accountStatus: s.account_status, emailVerified: !!s.email_verified_at, lastLoginAt: s.last_login_at });

const list = wrap(async (req, res) => {
  const where = [], vals = [];
  const status = String(req.query.status || "");
  if (["pending", "approved", "suspended", "rejected"].includes(status)) { vals.push(status); where.push(`s.status = $${vals.length}`); }
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q) { vals.push(`%${q}%`); where.push(`(s.name ILIKE $${vals.length} OR s.contact_name ILIKE $${vals.length} OR s.contact_email ILIKE $${vals.length})`); }
  const [rows, counts] = await Promise.all([
    query(`${SQL} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY (s.status = 'pending') DESC, s.created_at DESC LIMIT 500`, vals),
    query(`SELECT status, count(*)::int AS n FROM sellers GROUP BY status`),
  ]);
  res.json({ data: rows.rows.map(out), counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) });
});

async function load(id) {
  const s = (await query(`${SQL} WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw new HttpError(404, "Seller not found");
  return s;
}
const get = wrap(async (req, res) => res.json({ data: out(await load(uuid(req.params.id))) }));

const percent = z.preprocess((v) => (v === "" || v == null ? undefined : Number(v)), z.number({ error: "Enter a percentage" }).min(0, "Use 0 to 100").max(100, "Use 0 to 100"));
const patchBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: clearable(2000),
  contactPhone: clearable(40),
  country: clearable(80),
  city: clearable(80),
  address: clearable(300),
  websiteUrl: clearableUrl,
  payoutDetails: clearable(1000),
  adminNotes: clearable(4000),
  commissionPercent: percent,
  isOfficial: z.boolean(),
}).partial();
const COLS = { name: "name", description: "description", contactPhone: "contact_phone", country: "country", city: "city", address: "address", websiteUrl: "website_url", payoutDetails: "payout_details", adminNotes: "admin_notes" };

const patch = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = patchBody.parse(req.body);
  const before = await load(id);
  const sets = [], vals = [id];
  for (const [k, col] of Object.entries(COLS)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  if (b.commissionPercent !== undefined) { vals.push(Math.round(b.commissionPercent * 100)); sets.push(`commission_bps = $${vals.length}`); }
  if (b.isOfficial !== undefined) { vals.push(b.isOfficial); sets.push(`is_official = $${vals.length}`); }
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  await query(`UPDATE sellers SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, vals);
  if (b.commissionPercent !== undefined && b.commissionPercent !== before.commission_bps / 100)
    await audit.record(req, { action: "seller.commission_changed", summary: `Changed ${before.name}'s commission to ${b.commissionPercent}%`, entityType: "seller", entityId: id, meta: { from: before.commission_bps / 100, to: b.commissionPercent } });
  if (b.isOfficial !== undefined && b.isOfficial !== !!before.is_official)
    await audit.record(req, { action: b.isOfficial ? "seller.official_on" : "seller.official_off", summary: `${b.isOfficial ? "Marked" : "Removed"} ${before.name} ${b.isOfficial ? "as" : "from"} an official store`, entityType: "seller", entityId: id });
  res.json({ data: out(await load(id)) });
});

// approve: pending/rejected -> approved. reject: pending -> rejected. suspend: approved -> suspended. reinstate: suspended -> approved.
const MOVES = { approve: [["pending", "rejected"], "approved", "approved"], reject: [["pending"], "rejected", "rejected"], suspend: [["approved"], "suspended", "suspended"], reinstate: [["suspended"], "approved", "reinstated"] };
const statusBody = z.object({ action: z.enum(["approve", "reject", "suspend", "reinstate"]), note: opt(1000) });

const setStatus = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = statusBody.parse(req.body);
  const [from, to, mail] = MOVES[b.action];
  if (["reject", "suspend"].includes(b.action) && !b.note) throw new HttpError(400, b.action === "reject" ? "Tell the seller why their application wasn't approved." : "Tell the seller why their account is being paused.");
  const cur = await load(id);
  if (!from.includes(cur.status)) throw new HttpError(409, `This seller is ${cur.status}, so you can't ${b.action} them.`);
  await query(
    `UPDATE sellers SET status = $2, review_note = $3, approved_at = CASE WHEN $2 = 'approved' THEN COALESCE(approved_at, now()) ELSE approved_at END, updated_at = now() WHERE id = $1`,
    [id, to, b.note ?? null]);
  const next = await load(id);
  notify.sellerStatusChanged(mailOut(next), mail, b.note ?? null);
  await audit.record(req, { action: `seller.${mail}`, summary: `${{ approved: "Approved", rejected: "Rejected", suspended: "Suspended", reinstated: "Reinstated" }[mail]} seller ${cur.name}`, entityType: "seller", entityId: id, meta: { note: b.note ?? null } });
  res.json({ data: out(next) });
});

module.exports = { list, get, patch, setStatus };
