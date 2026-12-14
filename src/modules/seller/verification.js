// "Verified as legitimate": document upload (seller side) and review (staff side) share one module.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const audit = require("../../shared/audit");

const KINDS = { business_certificate: "Business registration certificate (original copy)", kra_pin: "KRA PIN certificate" };
const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = {
  "application/pdf": (b) => b.subarray(0, 5).toString() === "%PDF-",
  "image/png": (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) => b.length > 12 && b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP",
};
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const kindOf = (v) => { if (!KINDS[v]) throw new HttpError(404, "Not found"); return v; };
const META = `kind, filename, mime, size_bytes, status, review_note, reviewed_at, updated_at`;
const docOut = (d) => ({ kind: d.kind, label: KINDS[d.kind], filename: d.filename, mime: d.mime, sizeBytes: d.size_bytes, status: d.status, note: d.review_note, reviewedAt: d.reviewed_at, submittedAt: d.updated_at });

async function overview(sellerId) {
  const [docs, s] = await Promise.all([
    query(`SELECT ${META} FROM seller_documents WHERE seller_id = $1`, [sellerId]),
    query(`SELECT is_verified, verified_at FROM sellers WHERE id = $1`, [sellerId]),
  ]);
  return { verified: !!s.rows[0]?.is_verified, verifiedAt: s.rows[0]?.verified_at ?? null, documents: Object.keys(KINDS).map((k) => { const d = docs.rows.find((r) => r.kind === k); return d ? docOut(d) : { kind: k, label: KINDS[k], status: "missing" }; }) };
}

/** Verified exactly when every required document has been accepted. */
async function recompute(sellerId) {
  const { rows } = await query(`SELECT count(*) FILTER (WHERE status = 'accepted')::int AS ok FROM seller_documents WHERE seller_id = $1`, [sellerId]);
  const ok = rows[0].ok === Object.keys(KINDS).length;
  const r = await query(`UPDATE sellers SET is_verified = $2, verified_at = CASE WHEN $2 THEN COALESCE(verified_at, now()) ELSE NULL END WHERE id = $1 RETURNING *`, [sellerId, ok]);
  return r.rows[0];
}

// ---- seller side ----
const mine = wrap(async (req, res) => res.json({ data: await overview(req.seller.id) }));

const uploadBody = z.object({ filename: z.string().trim().min(1).max(160), dataUrl: z.string().max(8_000_000) });
const upload = wrap(async (req, res) => {
  const kind = kindOf(req.params.kind);
  const b = uploadBody.parse(req.body);
  const m = /^data:([a-z/+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(b.dataUrl);
  if (!m || !TYPES[m[1]]) throw new HttpError(400, "Please upload a PDF, or a PNG/JPG/WebP photo or scan.");
  const bytes = Buffer.from(m[2], "base64");
  if (!TYPES[m[1]](bytes)) throw new HttpError(400, "That file doesn't look like a real " + m[1].split("/")[1].toUpperCase() + ".");
  if (bytes.length > MAX_BYTES) throw new HttpError(400, "That file is too large. Please keep it under 5 MB.");
  const cur = (await query(`SELECT status FROM seller_documents WHERE seller_id = $1 AND kind = $2`, [req.seller.id, kind])).rows[0];
  if (cur?.status === "accepted") throw new HttpError(409, "This document was already accepted.");
  await query(
    `INSERT INTO seller_documents (seller_id, kind, filename, mime, size_bytes, data) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (seller_id, kind) DO UPDATE SET filename = $3, mime = $4, size_bytes = $5, data = $6, status = 'submitted', review_note = NULL, reviewed_at = NULL, updated_at = now()`,
    [req.seller.id, kind, b.filename.replace(/[\r\n"\\/]/g, "_"), m[1], bytes.length, bytes]);
  notify.verificationSubmitted(req.seller, KINDS[kind]);
  res.json({ data: await overview(req.seller.id) });
});

// ---- staff side ----
const adminGet = wrap(async (req, res) => {
  const { rows } = await query(`SELECT id FROM sellers WHERE id = $1`, [req.params.id]).catch(() => ({ rows: [] }));
  if (!rows[0]) throw new HttpError(404, "Seller not found");
  res.json({ data: await overview(rows[0].id) });
});

const adminFile = wrap(async (req, res) => {
  const kind = kindOf(req.params.kind);
  const d = (await query(`SELECT filename, mime, data FROM seller_documents WHERE seller_id = $1 AND kind = $2`, [req.params.id, kind]).catch(() => ({ rows: [] }))).rows[0];
  if (!d) throw new HttpError(404, "No document uploaded");
  res.set({ "Content-Type": d.mime, "Content-Disposition": `inline; filename="${d.filename}"`, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Cache-Control": "private, no-store" });
  res.send(d.data);
});

const reviewBody = z.object({ decision: z.enum(["accepted", "rejected"]), note: z.string().trim().max(500).optional() });
const adminReview = wrap(async (req, res) => {
  const kind = kindOf(req.params.kind);
  const b = reviewBody.parse(req.body);
  if (b.decision === "rejected" && !b.note) throw new HttpError(400, "Tell the seller what to fix.");
  const d = (await query(`UPDATE seller_documents SET status = $3, review_note = $4, reviewed_at = now() WHERE seller_id = $1 AND kind = $2 AND status = 'submitted' RETURNING id`, [req.params.id, kind, b.decision, b.note || null]).catch(() => ({ rows: [] }))).rows[0];
  if (!d) throw new HttpError(409, "There is no waiting document of this kind to review.");
  const before = (await query(`SELECT is_verified FROM sellers WHERE id = $1`, [req.params.id])).rows[0];
  const seller = await recompute(req.params.id);
  await audit.record(req, { action: `seller.document_${b.decision}`, summary: `${b.decision === "accepted" ? "Accepted" : "Rejected"} ${KINDS[kind]} for ${seller.name}`, entityType: "seller", entityId: seller.id });
  const mailSeller = { name: seller.name, contactEmail: seller.contact_email };
  if (!before.is_verified && seller.is_verified) notify.verificationResult(mailSeller, { outcome: "verified" });
  else if (b.decision === "rejected") notify.verificationResult(mailSeller, { outcome: "rejected", label: KINDS[kind], note: b.note });
  res.json({ data: await overview(seller.id) });
});

/** Staff can also take the badge away (for example if a document turns out to be invalid). */
const adminRevoke = wrap(async (req, res) => {
  const note = z.string().trim().min(3, "Say why").max(500).parse(req.body?.note);
  const { rows } = await query(`SELECT * FROM sellers WHERE id = $1`, [req.params.id]).catch(() => ({ rows: [] }));
  if (!rows[0]) throw new HttpError(404, "Seller not found");
  await query(`UPDATE seller_documents SET status = 'rejected', review_note = $2, reviewed_at = now() WHERE seller_id = $1 AND status = 'accepted'`, [rows[0].id, note]);
  await recompute(rows[0].id);
  await audit.record(req, { action: "seller.verification_revoked", summary: `Removed the verified badge from ${rows[0].name}`, entityType: "seller", entityId: rows[0].id });
  notify.verificationResult({ name: rows[0].name, contactEmail: rows[0].contact_email }, { outcome: "revoked", note });
  res.json({ data: await overview(rows[0].id) });
});

module.exports = { mine, upload, adminGet, adminFile, adminReview, adminRevoke };
