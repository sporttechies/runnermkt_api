// Delivery riders: the people who carry orders to customers. Just an address book for staff.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("./util");

const phone = z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, "Enter a phone number, for example 0712 345 678");
const body = z.object({
  name: z.string().trim().min(2, "Enter a name").max(100),
  phone,
  phoneAlt: z.union([phone, z.literal("")]).optional().nullable(),
  vehicle: z.enum(["motorbike", "car", "bicycle", "other"]),
  plate: opt(20), area: opt(120), notes: opt(300),
  active: z.boolean().default(true),
});
const out = (r) => ({ id: r.id, name: r.name, phone: r.phone, phoneAlt: r.phone_alt, vehicle: r.vehicle, plate: r.plate, area: r.area, notes: r.notes, active: r.active, createdAt: r.created_at });
const dupe = (e) => { if (e.code === "23505") throw new HttpError(409, "A rider with that phone number is already saved."); throw e; };
const vals = (b) => [b.name, b.phone, b.phoneAlt || null, b.vehicle, b.plate ?? null, b.area ?? null, b.notes ?? null, b.active];

const list = wrap(async (_req, res) => {
  const { rows } = await query(`SELECT * FROM delivery_riders ORDER BY active DESC, lower(name)`);
  res.json({ data: rows.map(out) });
});
const create = wrap(async (req, res) => {
  const b = body.parse(req.body);
  const r = (await query(`INSERT INTO delivery_riders (name, phone, phone_alt, vehicle, plate, area, notes, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, vals(b)).catch(dupe)).rows[0];
  res.status(201).json({ data: out(r) });
});
const update = wrap(async (req, res) => {
  const b = body.parse(req.body);
  const r = (await query(`UPDATE delivery_riders SET name=$2, phone=$3, phone_alt=$4, vehicle=$5, plate=$6, area=$7, notes=$8, active=$9, updated_at=now() WHERE id=$1 RETURNING *`, [uuid(req.params.id), ...vals(b)]).catch(dupe)).rows[0];
  if (!r) throw new HttpError(404, "Rider not found");
  res.json({ data: out(r) });
});
const remove = wrap(async (req, res) => {
  const r = await query(`DELETE FROM delivery_riders WHERE id = $1`, [uuid(req.params.id)]);
  if (!r.rowCount) throw new HttpError(404, "Rider not found");
  res.json({ ok: true });
});
module.exports = { list, create, update, remove };
