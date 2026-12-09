// Helpers shared by every kind of account (customers, sellers, admins).
const bcrypt = require("bcryptjs");
const { query } = require("../config/db");
const { HttpError } = require("./http-error");

const AUDIENCE_TYPES = { customer: ["customer"], vendor: ["vendor"], staff: ["admin", "owner"] };
// How long a sign-in lasts. Staff sessions are short on purpose; owners the shortest.
const SESSION = { customer: "30d", vendor: "7d", admin: "8h", owner: "4h" };

const publicUser = (a) => ({
  id: a.id,
  email: a.email,
  name: a.name ?? a.display_name,
  role: a.role ?? a.account_type,
  emailVerified: a.emailVerified ?? !!a.email_verified_at,
  passwordSet: a.passwordSet ?? a.password_set !== false,
});

async function emailTaken(email, client) {
  return (await (client || { query }).query(`SELECT 1 FROM auth_accounts WHERE lower(email) = lower($1)`, [email])).rows.length > 0;
}

/** Inserts an account. Throws a friendly 409 if the email is already used. `client` lets it join a transaction. */
async function createAccount({ email, name, password, type, verified = false, passwordSet = true }, client) {
  const hash = await bcrypt.hash(password, 12);
  try {
    return (await (client || { query }).query(
      `INSERT INTO auth_accounts (email, display_name, password_hash, account_type, email_verified_at, password_set)
       VALUES ($1,$2,$3,$4, CASE WHEN $5 THEN now() END, $6)
       RETURNING id, email, display_name AS name, account_type, email_verified_at, password_set`,
      [email.trim().toLowerCase(), name, hash, type, verified, passwordSet])).rows[0];
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "An account already exists for this email. Try signing in.");
    throw e;
  }
}

module.exports = { AUDIENCE_TYPES, SESSION, publicUser, emailTaken, createAccount };
