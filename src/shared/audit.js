// Audit log. Staff and owner changes are recorded automatically (every successful POST/PUT/PATCH/DELETE
// by a signed-in admin or owner). Request bodies are never stored, so passwords can't leak in here.
const { query } = require("../config/db");

const STAFF = new Set(["admin", "owner"]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const VERB = { POST: "Created / ran", PUT: "Updated", PATCH: "Updated", DELETE: "Deleted" };

async function insert(row) {
  try {
    await query(
      `INSERT INTO audit_log (actor_id, actor_name, actor_email, actor_role, action, method, path, status, entity_type, entity_id, summary, meta, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [row.actorId ?? null, row.actorName ?? null, row.actorEmail ?? null, row.actorRole ?? null, row.action, row.method ?? null, row.path ?? null,
       row.status ?? null, row.entityType ?? null, row.entityId ?? null, row.summary ?? null, row.meta ? JSON.stringify(row.meta) : null, row.ip ?? null]);
  } catch (e) {
    console.error("[audit] write failed:", e.message);
  }
}

const pathOf = (req) => (req.originalUrl || req.url || "").split("?")[0];

/**
 * Explicit, human-readable entry (sign-ins, sensitive actions). Pass the request for the actor and IP,
 * or an `actor` object when nobody is signed in yet. Marks the request so the automatic entry is skipped.
 */
function record(req, { action, summary, entityType, entityId, meta, actor, status }) {
  if (req) req.auditHandled = true;
  const a = actor || (req && req.user ? { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role } : {});
  return insert({
    actorId: a.id, actorName: a.name, actorEmail: a.email, actorRole: a.role, action, summary, entityType, entityId: entityId ? String(entityId) : null, meta,
    method: req && req.method, path: req && pathOf(req), status, ip: req && req.ip,
  });
}

function describe(method, pattern) {
  const parts = pattern.split("/").filter((p) => p && p !== "api" && !p.startsWith(":"));
  return `${VERB[method] || method} ${parts.join(" / ")}`.trim();
}

/** Express middleware: logs successful writes made by admins and owners. */
function middleware(req, res, next) {
  if (!VERB[req.method]) return next();
  res.on("finish", () => {
    try {
      if (req.auditHandled || !req.user || !STAFF.has(req.user.role) || res.statusCode >= 400) return;
      const path = pathOf(req);
      const ids = path.match(UUID) || [];
      const pattern = path.replace(UUID, ":id");
      insert({
        actorId: req.user.id, actorName: req.user.name, actorEmail: req.user.email, actorRole: req.user.role,
        action: `${req.method} ${pattern}`, method: req.method, path, status: res.statusCode,
        entityId: ids[0] || null, summary: describe(req.method, pattern), ip: req.ip,
      });
    } catch (e) {
      console.error("[audit] middleware failed:", e.message);
    }
  });
  next();
}

module.exports = { record, middleware, insert };
