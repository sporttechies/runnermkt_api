// Where RunnerMKT delivers: camps, the town centre and the pickup station, each with its own fee.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("./util");

const body = z.object({
  name: z.string().trim().min(2, "Enter a name").max(120),
  type: z.enum(["camp", "center", "pickup"]),
  feeCents: z.number().int().min(0, "The fee can't be negative").max(100000000),
  estimatedDays: opt(40),
  description: opt(200),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(100000).default(0),
});
const out = (p, used = 0) => ({ id: p.id, name: p.name, type: p.type, feeCents: p.fee_cents, estimatedDays: p.estimated_days, description: p.description, latitude: p.latitude == null ? null : Number(p.latitude), longitude: p.longitude == null ? null : Number(p.longitude), active: p.active, sortOrder: p.sort_order, orders: used });
const dupe = (e) => { if (e.code === "23505") throw new HttpError(409, "A delivery point with that name already exists."); throw e; };

const list = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT p.*, (SELECT count(*)::int FROM orders o WHERE o.delivery_point_id = p.id) AS used FROM delivery_points p ORDER BY p.sort_order, p.name`);
  res.json({ data: rows.map((r) => out(r, r.used)) });
});

const create = wrap(async (req, res) => {
  const b = body.parse(req.body);
  const r = (await query(`INSERT INTO delivery_points (name, type, fee_cents, estimated_days, description, active, sort_order, latitude, longitude) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [b.name, b.type, b.feeCents, b.estimatedDays ?? null, b.description ?? null, b.active, b.sortOrder, b.latitude ?? null, b.longitude ?? null]).catch(dupe)).rows[0];
  res.status(201).json({ data: out(r) });
});

const update = wrap(async (req, res) => {
  const b = body.parse(req.body);
  const r = (await query(`UPDATE delivery_points SET name=$2, type=$3, fee_cents=$4, estimated_days=$5, description=$6, active=$7, sort_order=$8, latitude=$9, longitude=$10, updated_at=now() WHERE id=$1 RETURNING *`,
    [uuid(req.params.id), b.name, b.type, b.feeCents, b.estimatedDays ?? null, b.description ?? null, b.active, b.sortOrder, b.latitude ?? null, b.longitude ?? null]).catch(dupe)).rows[0];
  if (!r) throw new HttpError(404, "Delivery point not found");
  res.json({ data: out(r) });
});

// Old orders keep their own copy of the name and fee, so a point can be deleted safely.
const remove = wrap(async (req, res) => {
  const r = await query(`DELETE FROM delivery_points WHERE id = $1`, [uuid(req.params.id)]);
  if (!r.rowCount) throw new HttpError(404, "Delivery point not found");
  if (!(await query(`SELECT 1 FROM delivery_points WHERE active`)).rowCount) console.warn("[delivery] no active delivery points left, customers cannot check out");
  res.json({ ok: true });
});

module.exports = { list, create, update, remove };
