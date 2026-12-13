// Sign-in and account security shared by customers, sellers and staff.
// Each app sends its own `audience`, so a customer can't sign in to the admin console and vice versa.
const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken } = require("../../shared/middleware/auth");
const { AUDIENCE_TYPES, SESSION, publicUser } = require("../../shared/accounts");
const tokens = require("../../shared/email-tokens");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");
const google = require("../../shared/google");
const settings = require("../../shared/settings");
const crypto = require("crypto");

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    next(e);
  }
};
const password = (msg = "Use at least 8 characters") => z.string().min(8, msg).max(128);
// A real hash to compare against when the email is unknown, so timing doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);

const loginBody = z.object({
  email: z.string().trim().email("Enter a valid email").max(254),
  password: z.string().min(1).max(128),
  audience: z.enum(["customer", "vendor", "staff"]),
});

const login = wrap(async (req, res) => {
  const b = loginBody.parse(req.body);
  const a = (await query(
    `SELECT id, email, display_name AS name, password_hash, account_type, account_status, email_verified_at, password_set
       FROM auth_accounts WHERE lower(email) = lower($1) AND account_type = ANY($2)`,
    [b.email, AUDIENCE_TYPES[b.audience]])).rows[0];
  const ok = await bcrypt.compare(b.password, a ? a.password_hash : DUMMY_HASH);
  if (!a || !ok || a.account_status !== "active") {
    if (a && !ok && b.audience === "staff") await audit.record(req, { action: "auth.login_failed", summary: "Failed sign-in attempt", actor: { id: a.id, name: a.name, email: a.email, role: a.account_type }, status: 401 });
    return res.status(401).json({ message: "Invalid email or password" });
  }
  await query(`UPDATE auth_accounts SET last_login_at = now() WHERE id = $1`, [a.id]);
  if (b.audience === "staff") await audit.record(req, { action: "auth.login", summary: "Signed in", actor: { id: a.id, name: a.name, email: a.email, role: a.account_type }, status: 200 });
  res.json({ token: signToken({ sub: a.id, role: a.account_type }, SESSION[a.account_type]), user: publicUser(a) });
});

// "Continue with Google" (customers only). A verified Google email signs into the matching customer account,
// links to it if it was created with a password, or creates a new customer account.
const googleBody = z.object({ credential: z.string().min(20).max(4000) });
const googleSignIn = wrap(async (req, res) => {
  const { credential } = googleBody.parse(req.body);
  const g = await google.verify(credential);
  if (!g.email || !g.emailVerified) throw new HttpError(400, "Your Google account does not have a verified email, so we cannot use it to sign in.");
  const cols = `id, email, display_name AS name, account_type, account_status, email_verified_at, password_set, google_sub`;
  let a = (await query(`SELECT ${cols} FROM auth_accounts WHERE google_sub = $1`, [g.sub])).rows[0];
  let created = false;
  if (!a) {
    a = (await query(`SELECT ${cols} FROM auth_accounts WHERE lower(email) = $1`, [g.email])).rows[0];
    if (a) {
      if (a.account_type !== "customer") throw new HttpError(409, "This email belongs to a seller or staff account. Sign in to that app instead.");
      if (a.google_sub && a.google_sub !== g.sub) throw new HttpError(409, "This email is already linked to a different Google account.");
      if (a.account_status === "active") await query(`UPDATE auth_accounts SET google_sub = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, [a.id, g.sub]);
    } else {
      await settings.assertSignupsOpen("customers");
      const { pool } = require("../../config/db");
      const { createAccount } = require("../../shared/accounts");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const name = (g.name || g.email.split("@")[0]).slice(0, 120);
        const acc = await createAccount({ email: g.email, name, password: crypto.randomBytes(24).toString("hex"), type: "customer", verified: true, passwordSet: false }, client);
        await client.query(`UPDATE auth_accounts SET google_sub = $2 WHERE id = $1`, [acc.id, g.sub]);
        await client.query(`INSERT INTO customers (account_id) VALUES ($1)`, [acc.id]);
        await client.query("COMMIT");
        a = { ...acc, account_status: "active" };
        created = true;
      } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
    }
  }
  if (a.account_status !== "active") return res.status(401).json({ message: "This account is not active. Contact support." });
  await query(`UPDATE auth_accounts SET last_login_at = now() WHERE id = $1`, [a.id]);
  res.status(created ? 201 : 200).json({ token: signToken({ sub: a.id, role: "customer" }, SESSION.customer), user: publicUser({ ...a, email_verified_at: a.email_verified_at || new Date() }), created });
});

const me = wrap(async (req, res) => res.json({ user: publicUser({ ...req.user, passwordSet: req.user.passwordSet }) }));

const changeBody = z.object({ currentPassword: z.string().max(128).optional(), newPassword: password() });
const changePassword = wrap(async (req, res) => {
  const b = changeBody.parse(req.body);
  const a = (await query(`SELECT password_hash, password_set, account_type FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  // People who were invited and never chose a password have nothing to confirm yet.
  if (a.password_set && !(await bcrypt.compare(b.currentPassword || "", a.password_hash))) throw new HttpError(400, "Your current password isn't right");
  await query(`UPDATE auth_accounts SET password_hash = $2, password_set = true, password_changed_at = now(), updated_at = now() WHERE id = $1`, [req.user.id, await bcrypt.hash(b.newPassword, 12)]);
  await audit.record(req, { action: "auth.password_changed", summary: "Changed their password", status: 200 });
  // Other devices are signed out; this one gets a fresh token.
  res.json({ ok: true, token: signToken({ sub: req.user.id, role: req.user.role }, SESSION[req.user.role]) });
});

// "Sign out everywhere": invalidates every token issued up to now (one second ahead, so a token issued this same second dies too).
const signOutEverywhere = wrap(async (req, res) => {
  await query(`UPDATE auth_accounts SET password_changed_at = now() + interval '1 second' WHERE id = $1`, [req.user.id]);
  res.json({ ok: true });
});

const tokenBody = z.object({ token: z.string().min(20).max(200) });
const verify = wrap(async (req, res) => {
  const { token } = tokenBody.parse(req.body);
  const id = await tokens.consume(token, "verify_email");
  const a = (await query(`UPDATE auth_accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING account_type`, [id])).rows[0];
  res.json({ verified: true, accountType: a.account_type });
});

const resend = wrap(async (req, res) => {
  if (req.user.emailVerified) return res.json({ alreadyVerified: true });
  if (await tokens.issuedRecently(req.user.id, "verify_email")) throw new HttpError(429, "We just sent you an email. Please wait a minute before asking for another.");
  await notify.sendVerification({ id: req.user.id, email: req.user.email, name: req.user.name, account_type: req.user.role });
  res.json({ sent: true });
});

const forgotBody = z.object({ email: z.string().trim().email().max(254), audience: z.enum(["customer", "vendor", "staff"]) });
const forgot = wrap(async (req, res) => {
  const b = forgotBody.parse(req.body);
  const a = (await query(`SELECT id, email, display_name AS name, account_type FROM auth_accounts WHERE lower(email) = lower($1) AND account_type = ANY($2) AND account_status = 'active'`, [b.email, AUDIENCE_TYPES[b.audience]])).rows[0];
  if (a && !(await tokens.issuedRecently(a.id, "reset_password"))) notify.sendPasswordReset(a);
  // Same answer whether or not the email exists, so this can't be used to find out who has an account.
  res.json({ message: "If there's an account for that email, we've sent a link to reset the password." });
});

const resetBody = z.object({ token: z.string().min(20).max(200), newPassword: password() });
const reset = wrap(async (req, res) => {
  const b = resetBody.parse(req.body);
  const id = await tokens.consume(b.token, "reset_password");
  // Following the link proves the person controls the inbox, so the email counts as verified too.
  await query(
    `UPDATE auth_accounts SET password_hash = $2, password_set = true, password_changed_at = now(), email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`,
    [id, await bcrypt.hash(b.newPassword, 12)]);
  res.json({ ok: true });
});

module.exports = { googleSignIn, login, me, changePassword, signOutEverywhere, verify, resend, forgot, reset, wrap };
