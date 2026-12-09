const { z } = require("zod");
const bcrypt = require("bcryptjs");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (e) {
    next(e);
  }
};
const uuid = (v) => {
  const r = z.uuid().safeParse(v);
  if (!r.success) throw new HttpError(404, "Not found");
  return r.data;
};
const int = (v, def, min, max) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || def));

/** Re-checks the signed-in owner's password before a sensitive change. */
async function confirmOwnerPassword(req, supplied) {
  const row = (await query(`SELECT password_hash FROM auth_accounts WHERE id = $1`, [req.user.id])).rows[0];
  if (typeof supplied !== "string" || !supplied || !(await bcrypt.compare(supplied, row.password_hash)))
    throw new HttpError(403, "Enter your own password to confirm this change", "confirm_password");
}

module.exports = { wrap, uuid, int, confirmOwnerPassword };
