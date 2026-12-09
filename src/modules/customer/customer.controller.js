// Customer account API (mounted at /api/customer). Sign-in, password and email confirmation live in /api/auth (audience "customer").
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken, requireRole } = require("../../shared/middleware/auth");
const { SESSION, publicUser, createAccount } = require("../../shared/accounts");
const settings = require("../../shared/settings");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");

const phone = z.string().trim().min(5, "Enter a phone number").max(40);
const registerBody = z.object({
  name: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  password: z.string().min(8, "Use at least 8 characters").max(128),
  phone: opt(40),
});

const register = wrap(async (req, res) => {
  await settings.assertSignupsOpen("customers");
  const b = registerBody.parse(req.body);
  const client = await pool.connect();
  let account;
  try {
    await client.query("BEGIN");
    account = await createAccount({ email: b.email, name: b.name, password: b.password, type: "customer" }, client);
    await client.query(`INSERT INTO customers (account_id, phone) VALUES ($1,$2)`, [account.id, b.phone ?? null]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  notify.sendVerification(account);
  res.status(201).json({ token: signToken({ sub: account.id, role: "customer" }, SESSION.customer), user: publicUser(account) });
});

const customerOnly = requireRole("customer");

async function profile(req) {
  const c = (await query(`SELECT phone FROM customers WHERE account_id = $1`, [req.user.id])).rows[0];
  return { user: publicUser({ ...req.user, passwordSet: req.user.passwordSet }), phone: c?.phone ?? null };
}
const me = wrap(async (req, res) => res.json(await profile(req)));

const profileBody = z.object({ name: z.string().trim().min(2).max(120), phone: z.preprocess((v) => (v === "" ? null : v), phone.nullable()) }).partial();
const profilePatch = wrap(async (req, res) => {
  const b = profileBody.parse(req.body);
  if (b.name === undefined && b.phone === undefined) throw new HttpError(400, "Nothing to update");
  if (b.name) await query(`UPDATE auth_accounts SET display_name = $2, updated_at = now() WHERE id = $1`, [req.user.id, b.name]);
  if (b.phone !== undefined) await query(`INSERT INTO customers (account_id, phone) VALUES ($1,$2) ON CONFLICT (account_id) DO UPDATE SET phone = EXCLUDED.phone, updated_at = now()`, [req.user.id, b.phone]);
  req.user.name = b.name ?? req.user.name;
  res.json(await profile(req));
});

// ---- addresses
const MAX_ADDRESSES = 10;
const out = (a) => ({ id: a.id, label: a.label, recipient: a.recipient, phone: a.phone, line1: a.line1, line2: a.line2, city: a.city, region: a.region, postalCode: a.postal_code, country: a.country, isDefault: a.is_default });
const addressBody = z.object({
  label: opt(40),
  recipient: z.string().trim().min(2, "Enter the recipient's name").max(120),
  phone,
  line1: z.string().trim().min(3, "Enter the street address").max(200),
  line2: opt(200),
  city: z.string().trim().min(2, "Enter the town or city").max(100),
  region: opt(100),
  postalCode: opt(20),
  country: z.string().trim().min(2).max(80),
  isDefault: z.boolean(),
});
const DEFAULTS = { country: "Kenya", isDefault: false };

const addressList = wrap(async (req, res) => {
  const { rows } = await query(`SELECT * FROM customer_addresses WHERE account_id = $1 ORDER BY is_default DESC, created_at`, [req.user.id]);
  res.json({ data: rows.map(out) });
});

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await fn(client);
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const addressCreate = wrap(async (req, res) => {
  const b = addressBody.parse({ ...DEFAULTS, ...req.body });
  const row = await withTx(async (db) => {
    const n = (await db.query(`SELECT count(*)::int AS n FROM customer_addresses WHERE account_id = $1`, [req.user.id])).rows[0].n;
    if (n >= MAX_ADDRESSES) throw new HttpError(400, `You can save up to ${MAX_ADDRESSES} addresses. Remove one first.`);
    const makeDefault = b.isDefault || n === 0;
    if (makeDefault) await db.query(`UPDATE customer_addresses SET is_default = false WHERE account_id = $1`, [req.user.id]);
    return (await db.query(
      `INSERT INTO customer_addresses (account_id, label, recipient, phone, line1, line2, city, region, postal_code, country, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [req.user.id, b.label ?? null, b.recipient, b.phone, b.line1, b.line2 ?? null, b.city, b.region ?? null, b.postalCode ?? null, b.country, makeDefault])).rows[0];
  });
  res.status(201).json({ data: out(row) });
});

const addressUpdate = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const cur = (await query(`SELECT * FROM customer_addresses WHERE id = $1 AND account_id = $2`, [id, req.user.id])).rows[0];
  if (!cur) throw new HttpError(404, "Address not found");
  const b = addressBody.parse({
    label: cur.label ?? undefined, recipient: cur.recipient, phone: cur.phone, line1: cur.line1, line2: cur.line2 ?? undefined, city: cur.city,
    region: cur.region ?? undefined, postalCode: cur.postal_code ?? undefined, country: cur.country, isDefault: cur.is_default, ...req.body,
  });
  if (cur.is_default && b.isDefault === false) throw new HttpError(400, "Pick another address as your default instead.");
  const row = await withTx(async (db) => {
    if (b.isDefault) await db.query(`UPDATE customer_addresses SET is_default = false WHERE account_id = $1 AND id <> $2`, [req.user.id, id]);
    return (await db.query(
      `UPDATE customer_addresses SET label=$2, recipient=$3, phone=$4, line1=$5, line2=$6, city=$7, region=$8, postal_code=$9, country=$10, is_default=$11, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, b.label ?? null, b.recipient, b.phone, b.line1, b.line2 ?? null, b.city, b.region ?? null, b.postalCode ?? null, b.country, b.isDefault])).rows[0];
  });
  res.json({ data: out(row) });
});

const addressDelete = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  await withTx(async (db) => {
    const gone = (await db.query(`DELETE FROM customer_addresses WHERE id = $1 AND account_id = $2 RETURNING is_default`, [id, req.user.id])).rows[0];
    if (!gone) throw new HttpError(404, "Address not found");
    // Keep one default: the oldest remaining address takes over.
    if (gone.is_default) await db.query(`UPDATE customer_addresses SET is_default = true WHERE id = (SELECT id FROM customer_addresses WHERE account_id = $1 ORDER BY created_at LIMIT 1)`, [req.user.id]);
  });
  res.json({ ok: true });
});

module.exports = { register, customerOnly, me, profilePatch, addressList, addressCreate, addressUpdate, addressDelete };
