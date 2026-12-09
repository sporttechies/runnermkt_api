// One-time tokens for "verify your email" and "reset / choose your password" links.
// Only a SHA-256 hash is stored, so a database leak can't be used to take over accounts.
const crypto = require("crypto");
const { query } = require("../config/db");
const { HttpError } = require("./http-error");

const TTL = { verify_email: 3 * 24 * 60 * 60 * 1000, reset_password: 60 * 60 * 1000 };
const hash = (raw) => crypto.createHash("sha256").update(raw).digest("hex");

/** Creates a fresh token (earlier unused ones for the same purpose stop working) and returns the raw value for the link. */
async function issue(accountId, purpose, { ttlMs } = {}) {
  const raw = crypto.randomBytes(32).toString("base64url");
  await query(`UPDATE auth_email_tokens SET used_at = now() WHERE account_id = $1 AND purpose = $2 AND used_at IS NULL`, [accountId, purpose]);
  await query(`INSERT INTO auth_email_tokens (account_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' milliseconds')::interval)`, [accountId, purpose, hash(raw), String(ttlMs || TTL[purpose])]);
  return raw;
}

/** Uses a token once. Returns the account id, or throws a friendly 400 if it is wrong, used or expired. */
async function consume(raw, purpose) {
  const r = typeof raw === "string" && raw.length >= 20 && raw.length <= 200
    ? (await query(`UPDATE auth_email_tokens SET used_at = now() WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now() RETURNING account_id`, [hash(raw), purpose])).rows[0]
    : null;
  if (!r) throw new HttpError(400, "This link is invalid or has expired. Please request a new one.", "invalid_token");
  return r.account_id;
}

/** True if a token for this purpose was issued in the last `ms` (stops resend spamming). */
async function issuedRecently(accountId, purpose, ms = 60000) {
  return (await query(`SELECT 1 FROM auth_email_tokens WHERE account_id = $1 AND purpose = $2 AND created_at > now() - ($3 || ' milliseconds')::interval`, [accountId, purpose, String(ms)])).rows.length > 0;
}

module.exports = { issue, consume, issuedRecently };
