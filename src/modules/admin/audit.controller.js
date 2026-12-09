const { query } = require("../../config/db");
const { wrap, int } = require("./util");

function build(req) {
  const where = [];
  const vals = [];
  const p = (v) => (vals.push(v), `$${vals.length}`);
  const q = String(req.query.q || "").trim();
  if (q) { const l = p(`%${q}%`); where.push(`(summary ILIKE ${l} OR action ILIKE ${l} OR actor_email ILIKE ${l} OR actor_name ILIKE ${l} OR entity_id ILIKE ${l} OR path ILIKE ${l})`); }
  if (/^[0-9a-f-]{36}$/i.test(String(req.query.actor || ""))) where.push(`actor_id = ${p(req.query.actor)}`);
  if (["admin", "owner"].includes(String(req.query.role || ""))) where.push(`actor_role = ${p(req.query.role)}`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || ""))) where.push(`at >= ${p(req.query.from)}::date`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || ""))) where.push(`at < (${p(req.query.to)}::date + 1)`);
  if (String(req.query.security) === "1") where.push("(action LIKE 'auth.%' OR action LIKE 'staff.%' OR action LIKE 'account.%' OR action LIKE 'settings.%')");
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", vals };
}

const outRow = (r) => ({
  id: Number(r.id), at: r.at, actorId: r.actor_id, actorName: r.actor_name, actorEmail: r.actor_email, actorRole: r.actor_role,
  action: r.action, summary: r.summary, entityType: r.entity_type, entityId: r.entity_id, method: r.method, path: r.path, status: r.status, meta: r.meta, ip: r.ip,
});

const list = wrap(async (req, res) => {
  const { sql, vals } = build(req);
  const limit = int(req.query.limit, 50, 1, 200);
  const offset = int(req.query.offset, 0, 0, 1e7);
  const total = (await query(`SELECT count(*)::int AS n FROM audit_log ${sql}`, vals)).rows[0].n;
  const rows = (await query(`SELECT * FROM audit_log ${sql} ORDER BY at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`, vals)).rows;
  res.json({ total, data: rows.map(outRow) });
});

// Spreadsheet formulas in text cells can run when a CSV is opened, so cells starting with = + - @ get a leading quote.
const cell = (v) => {
  let s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
const exportCsv = wrap(async (req, res) => {
  const { sql, vals } = build(req);
  const rows = (await query(`SELECT * FROM audit_log ${sql} ORDER BY at DESC, id DESC LIMIT 10000`, vals)).rows;
  const head = ["Time", "Who", "Email", "Role", "What", "Action", "Entity", "Status", "IP"];
  const lines = [head.map(cell).join(",")].concat(rows.map((r) => [new Date(r.at).toISOString(), r.actor_name, r.actor_email, r.actor_role, r.summary, r.action, r.entity_id, r.status, r.ip].map(cell).join(",")));
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send("﻿" + lines.join("\r\n"));
});

module.exports = { list, exportCsv };
