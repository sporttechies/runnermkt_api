// Custom curio requests: shared shapes and wording.
const crypto = require("crypto");
const { query } = require("../../config/db");

const ITEM_TYPES = { bracelet: "Bracelet", necklace: "Necklace", anklet: "Anklet", keyring: "Key ring", earrings: "Earrings", other: "Something else" };
const STATUSES = ["new", "contacted", "with_seller", "quoted", "confirmed", "in_progress", "ready", "completed", "cancelled"];
// What the customer reads for each stage.
const CUSTOMER_LABEL = { new: "Received", contacted: "We have been in touch", with_seller: "Being priced", quoted: "Being priced", confirmed: "Confirmed", in_progress: "Being made", ready: "Ready", completed: "Delivered", cancelled: "Cancelled" };

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newNumber = () => "CR-" + Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join("");

const SQL = `SELECT r.*, s.name AS seller_name, s.contact_email AS seller_email FROM custom_requests r LEFT JOIN sellers s ON s.id = r.seller_id`;
const find = async (id) => (await query(`${SQL} WHERE r.id = $1`, [id])).rows[0];

/** What the customer may see (no seller details, no internal notes). */
const customerOut = (r) => ({
  number: r.number, status: r.status, statusLabel: CUSTOMER_LABEL[r.status], itemType: r.item_type, itemLabel: ITEM_TYPES[r.item_type] || r.item_type,
  quantity: r.quantity, description: r.description, imageUrl: r.image_url, estimatedDays: r.estimated_days,
  priceCents: r.price_cents == null ? null : Number(r.price_cents), message: r.message_to_customer, createdAt: r.created_at, updatedAt: r.updated_at,
});
/** Everything RunnerMKT staff see. */
const adminOut = (r) => ({
  ...customerOut(r), id: r.id, contact: { name: r.contact_name, email: r.contact_email, phone: r.contact_phone, country: r.country },
  language: r.language, englishBrief: r.english_brief, adminNote: r.admin_note, sellerNote: r.seller_note,
  seller: r.seller_id ? { id: r.seller_id, name: r.seller_name } : null, assignedAt: r.assigned_at,
  sellerQuote: r.seller_price_cents == null ? null : { priceCents: Number(r.seller_price_cents), days: r.seller_days, quotedAt: r.quoted_at },
});
/** What an assigned seller sees: the brief to make the piece, never the customer's contact details. */
const sellerOut = (r) => ({
  id: r.id, number: r.number, status: r.status, itemType: r.item_type, itemLabel: ITEM_TYPES[r.item_type] || r.item_type, quantity: r.quantity,
  brief: r.english_brief || r.description, briefIsTranslated: !!r.english_brief, imageUrl: r.image_url, estimatedDays: r.estimated_days,
  quote: r.seller_price_cents == null ? null : { priceCents: Number(r.seller_price_cents), days: r.seller_days }, note: r.seller_note, assignedAt: r.assigned_at, createdAt: r.created_at,
});

module.exports = { ITEM_TYPES, STATUSES, CUSTOMER_LABEL, newNumber, find, SQL, customerOut, adminOut, sellerOut };
