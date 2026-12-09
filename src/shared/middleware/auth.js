const jwt = require("jsonwebtoken");
const { query } = require("../../config/db");

function jwtSecret() {
  if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is required");
  return process.env.JWT_SECRET;
}
const signToken = (claims, expiresIn = "8h") => jwt.sign(claims, jwtSecret(), { expiresIn, algorithm: "HS256" });

// Verifies the bearer token, then re-loads the account so disabled accounts and role changes
// take effect immediately (not only when the token expires). With no roles given it accepts any active account.
function requireRole(...roles) {
  return async (req, res, next) => {
    try {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (!token) return res.status(401).json({ message: "Authentication required" });
      let claims;
      try {
        claims = jwt.verify(token, jwtSecret(), { algorithms: ["HS256"] });
      } catch {
        return res.status(401).json({ message: "Invalid or expired token" });
      }
      const a = (await query(
        `SELECT id, email, display_name AS name, account_type, account_status, email_verified_at, password_changed_at, password_set FROM auth_accounts WHERE id = $1`,
        [claims.sub],
      )).rows[0];
      if (!a || a.account_status !== "active") return res.status(401).json({ message: "Session expired" });
      // A password change or "sign out everywhere" ends every session that started before it.
      if (a.password_changed_at && claims.iat < Math.floor(new Date(a.password_changed_at).getTime() / 1000)) return res.status(401).json({ message: "Session expired" });
      if (roles.length && !roles.includes(a.account_type)) return res.status(403).json({ message: "You do not have access to this" });
      req.user = { id: a.id, email: a.email, name: a.name, role: a.account_type, emailVerified: !!a.email_verified_at, passwordSet: a.password_set };
      next();
    } catch (e) {
      next(e);
    }
  };
}
const requireAuth = requireRole();

module.exports = { requireAuth, requireRole, signToken };
