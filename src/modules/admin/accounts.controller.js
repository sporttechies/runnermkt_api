// A directory of customers and sellers. Admins can switch an account off/on and send a password reset link.
// Staff are managed under /staff (owner only).
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");
const { wrap, uuid, int } = require("./util");

const TYPES = ["vendor", "customer"];
const LABEL = { vendor: "Seller", customer: "Customer" };

const list = wrap(async (req, res) => {
  const type = String(req.query.type || "");
  const vals = [TYPES.includes(type) ? [type] : TYPES];
  const where = [`account_type = ANY($1)`];
  const status = String(req.query.status || "");
  if (["active", "disabled"].includes(status)) { vals.push(status); where.push(`account_status = $${vals.length}`); }
  if (req.query.unverified === "1") where.push(`email_verified_at IS NULL`);
  const q = String(req.query.q || "").trim();
  if (q) { vals.push(`%${q}%`); where.push(`(email ILIKE $${vals.length} OR display_name ILIKE $${vals.length})`); }
  const limit = int(req.query.limit, 25, 1, 100), offset = int(req.query.offset, 0, 0, 1e6);
  const total = (await query(`SELECT count(*)::int AS n FROM auth_accounts WHERE ${where.join(" AND ")}`, vals)).rows[0].n;
  const rows = (await query(
    `SELECT id, email, display_name AS name, account_type AS type, account_status AS status, email_verified_at, last_login_at, created_at
       FROM auth_accounts WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id LIMIT ${limit} OFFSET ${offset}`, vals)).rows;
  const counts = (await query(`SELECT account_type AS type, count(*)::int AS n FROM auth_accounts WHERE account_type = ANY($1) GROUP BY 1`, [TYPES])).rows;
  res.json({
    total,
    counts: Object.fromEntries(counts.map((c) => [c.type, c.n])),
    data: rows.map((r) => ({ id: r.id, email: r.email, name: r.name, type: r.type, typeLabel: LABEL[r.type], status: r.status, emailVerified: !!r.email_verified_at, lastLoginAt: r.last_login_at, createdAt: r.created_at })),
  });
});

async function target(id) {
  const a = (await query(`SELECT id, email, display_name AS name, account_type, account_status AS status FROM auth_accounts WHERE id = $1 AND account_type = ANY($2)`, [id, TYPES])).rows[0];
  if (!a) throw new HttpError(404, "Account not found");
  return a;
}

const setStatus = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const { status } = z.object({ status: z.enum(["active", "disabled"]) }).parse(req.body);
  const a = await target(id);
  await query(`UPDATE auth_accounts SET account_status = $2, password_changed_at = CASE WHEN $2 = 'disabled' THEN now() + interval '1 second' ELSE password_changed_at END, updated_at = now() WHERE id = $1`, [id, status]);
  await audit.record(req, { action: status === "disabled" ? "account.disabled" : "account.enabled", summary: `${status === "disabled" ? "Disabled" : "Re-enabled"} ${LABEL[a.account_type].toLowerCase()} ${a.email}`, entityType: "account", entityId: id, meta: { type: a.account_type } });
  res.json({ ok: true, status });
});

const sendReset = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const a = await target(id);
  if (a.status !== "active") throw new HttpError(409, "This account is disabled");
  notify.sendPasswordReset({ id: a.id, email: a.email, name: a.name, account_type: a.account_type });
  await audit.record(req, { action: "account.reset_link_sent", summary: `Sent a password reset link to ${a.email}`, entityType: "account", entityId: id });
  res.json({ sent: true });
});

module.exports = { list, setStatus, sendReset };
