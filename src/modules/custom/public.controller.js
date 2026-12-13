// Customers: ask for a custom piece, and follow it with the request number + email.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const cloudinary = require("../../shared/cloudinary");
const { checkImageDataUrl } = require("../../shared/image-upload");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap } = require("../admin/util");
const s = require("./shared");

const body = z.object({
  name: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  phone: z.string().trim().min(5, "Enter a phone number we can reach you on").max(40),
  country: opt(80),
  itemType: z.enum(Object.keys(s.ITEM_TYPES)),
  quantity: z.coerce.number().int().min(1).max(500),
  description: z.string().trim().min(10, "Please describe what you would like (at least a sentence)").max(3000),
  language: opt(40),
  imageDataUrl: z.string().max(3_500_000).optional(),
  website: z.string().max(200).optional(), // hidden field: only bots fill it in
});

const create = wrap(async (req, res) => {
  const b = body.parse(req.body);
  if (b.website) return res.status(201).json({ data: { number: "CR-RECEIVED" } });
  let imageUrl = null;
  if (b.imageDataUrl) {
    checkImageDataUrl(b.imageDataUrl, { maxBytes: 2.5 * 1024 * 1024, label: "Your design picture" });
    imageUrl = (await cloudinary.uploadImage(b.imageDataUrl, "custom-requests")).url;
  }
  let row;
  for (let i = 0; i < 5 && !row; i++) {
    try {
      row = (await query(
        `INSERT INTO custom_requests (number, contact_name, contact_email, contact_phone, country, item_type, quantity, description, language, image_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [s.newNumber(), b.name, b.email, b.phone, b.country ?? null, b.itemType, b.quantity, b.description, b.language ?? null, imageUrl])).rows[0];
    } catch (e) { if (e.code !== "23505") throw e; }
  }
  if (!row) throw new HttpError(500, "Could not save your request. Please try again.");
  const full = await s.find(row.id);
  notify.customRequestReceived(full);
  res.status(201).json({ data: s.customerOut(full) });
});

const track = wrap(async (req, res) => {
  const b = z.object({ number: z.string().trim().max(30), email: z.string().trim().toLowerCase().max(254) }).parse(req.body);
  const r = (await query(`${s.SQL} WHERE r.number = upper($1) AND lower(r.contact_email) = $2`, [b.number, b.email])).rows[0];
  if (!r) throw new HttpError(404, "We could not find a request with that number and email.");
  res.json({ data: s.customerOut(r) });
});

const itemTypes = (_req, res) => res.json({ data: Object.entries(s.ITEM_TYPES).map(([value, label]) => ({ value, label })) });

module.exports = { create, track, itemTypes };
