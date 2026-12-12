// Who owes whom. RunnerMKT collects every payment (cash on delivery included) and owes each seller their items less commission; the team records payouts here.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid, int } = require("./util");
const { sellerSummary, sellerEntries, entryOut } = require("../orders/ledger");

const overview = wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT s.id, s.name, s.status, s.commission_bps,
            COALESCE((SELECT sum(amount_cents) FROM ledger_entries e WHERE e.seller_id = s.id), 0)::bigint AS balance,
            COALESCE((SELECT sum(commission_cents) FROM seller_orders so WHERE so.seller_id = s.id AND so.status = 'delivered'), 0)::bigint AS commission,
            COALESCE((SELECT sum(subtotal_cents) FROM seller_orders so WHERE so.seller_id = s.id AND so.status = 'delivered'), 0)::bigint AS sales,
            (SELECT count(*)::int FROM seller_orders so WHERE so.seller_id = s.id AND so.status = 'delivered') AS delivered
       FROM sellers s WHERE s.status IN ('approved', 'suspended') OR EXISTS (SELECT 1 FROM ledger_entries e WHERE e.seller_id = s.id)
      ORDER BY balance DESC, lower(s.name)`);
  const data = rows.map((r) => ({ id: r.id, name: r.name, status: r.status, commissionPercent: r.commission_bps / 100, balanceCents: Number(r.balance), commissionCents: Number(r.commission), salesCents: Number(r.sales), deliveredOrders: r.delivered }));
  res.json({
    data,
    totals: {
      commissionCents: data.reduce((n, r) => n + r.commissionCents, 0), salesCents: data.reduce((n, r) => n + r.salesCents, 0),
      owedToUsCents: -data.filter((r) => r.balanceCents < 0).reduce((n, r) => n + r.balanceCents, 0),
      weOweCents: data.filter((r) => r.balanceCents > 0).reduce((n, r) => n + r.balanceCents, 0),
    },
  });
});

const seller = wrap(async (req, res) => {
  const id = uuid(req.params.sellerId);
  const s = (await query(`SELECT id, name, status, commission_bps, payout_details, contact_email FROM sellers WHERE id = $1`, [id])).rows[0];
  if (!s) throw new HttpError(404, "Seller not found");
  const limit = int(req.query.limit, 50, 1, 200), page = int(req.query.page, 1, 1, 1000);
  const [summary, entries] = await Promise.all([sellerSummary(id), sellerEntries(id, { limit, offset: (page - 1) * limit })]);
  res.json({ seller: { id: s.id, name: s.name, status: s.status, commissionPercent: s.commission_bps / 100, payoutDetails: s.payout_details, contactEmail: s.contact_email }, summary, entries: entries.data, total: entries.total, page, pages: Math.max(1, Math.ceil(entries.total / limit)) });
});

const MAX = 1000000000;
const entryBody = z.object({
  kind: z.enum(["payment_in", "payment_out", "adjustment"]),
  amountCents: z.number().int().refine((n) => n !== 0, "Enter an amount").refine((n) => Math.abs(n) <= MAX, "That amount is too large"),
  note: z.string().trim().max(300).nullish().transform((v) => v || undefined),
  reference: opt(80),
});

/** payment_in: the seller paid us (their balance goes up). payment_out: we paid them. adjustment: any signed correction, with a note. */
const addEntry = wrap(async (req, res) => {
  const id = uuid(req.params.sellerId);
  const b = entryBody.parse(req.body);
  const s = (await query(`SELECT id, name, contact_email FROM sellers WHERE id = $1`, [id])).rows[0];
  if (!s) throw new HttpError(404, "Seller not found");
  if (b.kind !== "adjustment" && b.amountCents < 0) throw new HttpError(400, "Enter the amount as a positive number.");
  if (b.kind === "adjustment" && !b.note) throw new HttpError(400, "Explain the adjustment in the note.");
  const amount = b.kind === "payment_out" ? -b.amountCents : b.amountCents;
  const row = (await query(
    `INSERT INTO ledger_entries (seller_id, kind, amount_cents, note, reference, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id, b.kind, amount, b.note ?? null, b.reference ?? null, req.user.id])).rows[0];
  const summary = await sellerSummary(id);
  notify.ledgerEntry({ name: s.name, contactEmail: s.contact_email }, entryOut(row), summary.balanceCents);
  res.status(201).json({ entry: entryOut(row), summary });
});

module.exports = { overview, seller, addEntry };
