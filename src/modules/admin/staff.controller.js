// Staff (admins and owners). Owner-only. Making someone an owner, or changing an owner, needs the owner's own password.
const crypto = require("crypto");
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const accounts = require("../../shared/accounts");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");
const { wrap, uuid, confirmOwnerPassword } = require("./util");

const ROLES = {
  admin: { label: "Admin", description: "Runs the marketplace day to day: sellers, products, orders, customers and payouts. No access to staff, settings or the audit log." },
  owner: { label: "Owner", description: "Everything an admin can do, plus staff, settings and the audit log. Needs your password to be created." },
};
const roles = wrap(async (_req, res) => res.json({ data: Object.entries(ROLES).map(([key, v]) => ({ key, ...v })) }));

const SELECT = `SELECT id, display_name AS name, email, account_type AS role, account_status AS status, last_login_at, created_at, password_set FROM auth_accounts`;
const row = (a) => ({ id: a.id, name: a.name, email: a.email, role: a.role, status: a.status, lastLoginAt: a.last_login_at, createdAt: a.created_at, invitePending: a.password_set === false });

const list = wrap(async (_req, res) => {
  const { rows } = await query(`${SELECT} WHERE account_type IN ('admin','owner') ORDER BY (account_type = 'owner') DESC, account_status, lower(display_name)`);
  res.json({ data: rows.map(row) });
});

const createBody = z.object({
  name: z.string().trim().min(2, "Enter their name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  role: z.enum(["admin", "owner"], { error: "Choose a role" }),
  confirmPassword: z.string().max(128).optional(),
});

const create = wrap(async (req, res) => {
  const b = createBody.parse(req.body);
  if (b.role === "owner") await confirmOwnerPassword(req, b.confirmPassword);
  // Nobody knows this password: the person chooses their own from the invite link.
  const a = await accounts.createAccount({ email: b.email, name: b.name, password: crypto.randomBytes(24).toString("base64url"), type: b.role, passwordSet: false });
  notify.sendStaffInvite({ account: a, invitedBy: req.user.name });
  await audit.record(req, { action: "staff.created", summary: `Invited ${b.name} (${b.role})`, entityType: "account", entityId: a.id, meta: { email: b.email, role: b.role } });
  res.status(201).json({ data: row({ ...a, role: a.account_type, status: "active" }) });
});

async function target(id) {
  const a = (await query(`${SELECT} WHERE id = $1 AND account_type IN ('admin','owner')`, [id])).rows[0];
  if (!a) throw new HttpError(404, "Staff member not found");
  return a;
}
const activeOwners = async () => (await query(`SELECT count(*)::int AS n FROM auth_accounts WHERE account_type = 'owner' AND account_status = 'active'`)).rows[0].n;

const patchBody = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  role: z.enum(["admin", "owner"]).optional(),
  confirmPassword: z.string().max(128).optional(),
});
const patch = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const b = patchBody.parse(req.body);
  const a = await target(id);
  const changes = {};
  if (b.role && b.role !== a.role) {
    if (id === req.user.id) throw new HttpError(400, "You can't change your own role. Ask another owner.");
    await confirmOwnerPassword(req, b.confirmPassword);
    if (a.role === "owner" && a.status === "active" && (await activeOwners()) <= 1) throw new HttpError(409, "There must be at least one active owner");
    changes.role = { from: a.role, to: b.role };
  }
  if (b.name && b.name !== a.name) changes.name = { from: a.name, to: b.name };
  if (!Object.keys(changes).length) return res.json({ data: row(a) });
  // A role change signs the person out so the new role applies on their next sign-in.
  await query(
    `UPDATE auth_accounts SET display_name = COALESCE($2, display_name), account_type = COALESCE($3, account_type),
            password_changed_at = CASE WHEN $3::text IS NOT NULL THEN now() + interval '1 second' ELSE password_changed_at END, updated_at = now() WHERE id = $1`,
    [id, b.name ?? null, changes.role ? b.role : null]);
  await audit.record(req, { action: changes.role ? "staff.role_changed" : "staff.updated", summary: `Updated ${a.name}`, entityType: "account", entityId: id, meta: changes });
  res.json({ data: row(await target(id)) });
});

const setStatus = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const { status } = z.object({ status: z.enum(["active", "disabled"]) }).parse(req.body);
  const a = await target(id);
  if (a.status === status) return res.json({ data: row(a) });
  if (status === "disabled") {
    if (id === req.user.id) throw new HttpError(400, "You can't disable your own account");
    if (a.role === "owner" && (await activeOwners()) <= 1) throw new HttpError(409, "There must be at least one active owner");
  }
  // Disabling also ends any open session straight away.
  await query(`UPDATE auth_accounts SET account_status = $2, password_changed_at = CASE WHEN $2 = 'disabled' THEN now() + interval '1 second' ELSE password_changed_at END, updated_at = now() WHERE id = $1`, [id, status]);
  await audit.record(req, { action: status === "disabled" ? "staff.disabled" : "staff.enabled", summary: `${status === "disabled" ? "Disabled" : "Re-enabled"} ${a.name}`, entityType: "account", entityId: id });
  res.json({ data: row(await target(id)) });
});

const signOut = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const a = await target(id);
  if (id === req.user.id) throw new HttpError(400, "Use “Sign out everywhere” in My account to end your own sessions");
  await query(`UPDATE auth_accounts SET password_changed_at = now() + interval '1 second', updated_at = now() WHERE id = $1`, [id]);
  await audit.record(req, { action: "staff.signed_out", summary: `Signed ${a.name} out everywhere`, entityType: "account", entityId: id });
  res.json({ ok: true });
});

// Sends the invite again (if they never set a password) or a password reset link (if they did).
const sendLink = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const a = await target(id);
  if (a.status !== "active") throw new HttpError(409, "Re-enable this account first");
  const acc = { id: a.id, email: a.email, name: a.name, account_type: a.role };
  if (a.password_set === false) notify.sendStaffInvite({ account: acc, invitedBy: req.user.name });
  else notify.sendPasswordReset(acc);
  await audit.record(req, { action: "staff.link_sent", summary: `Sent ${a.name} a ${a.password_set === false ? "new invite" : "password reset link"}`, entityType: "account", entityId: id });
  res.json({ sent: true, kind: a.password_set === false ? "invite" : "reset" });
});

module.exports = { roles, list, create, patch, setStatus, signOut, sendLink };
