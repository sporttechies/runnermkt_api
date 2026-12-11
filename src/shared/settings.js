// System settings the owner can change without a deploy. Each key has a default and a validator,
// so the app works before anything is saved and a bad value can never be stored.
const { z } = require("zod");
const { query } = require("../config/db");
const { HttpError } = require("./http-error");

const DEFS = {
  // A short notice the store and seller app can show (maintenance, delays, news).
  announcement: {
    default: { enabled: false, level: "info", message: "" },
    schema: z.object({
      enabled: z.boolean(),
      level: z.enum(["info", "warning", "critical"]),
      message: z.string().trim().max(300),
    }).refine((v) => !v.enabled || v.message.length > 0, { message: "Write the message to show", path: ["message"] }),
  },
  // Switch sign-ups on or off per audience. Existing accounts are not affected.
  registrations: {
    default: { customers: true, vendors: true },
    schema: z.object({ customers: z.boolean(), vendors: z.boolean() }),
  },
  // Delivery fee charged once per seller in an order; free once that seller's items reach "freeOverCents" (null = never free).
  checkout: {
    default: { shippingCents: 0, freeOverCents: null },
    schema: z.object({ shippingCents: z.number().int().min(0).max(10000000), freeOverCents: z.number().int().min(0).max(1000000000).nullable() }),
  },
  // How many days after delivery a customer can ask to return items.
  returns: {
    default: { windowDays: 7 },
    schema: z.object({ windowDays: z.number().int().min(0).max(90) }),
  },
  // How customers can pay, and the bank / paybill / till details printed on invoices. (Secret keys for M-Pesa and Paystack live in the server .env, never here.)
  payments: {
    default: {
      methods: { cod: true, mpesa: false, paystack: false, invoice: false },
      invoiceDueDays: 3,
      bank: { bankName: "", accountName: "", accountNumber: "", branch: "", swift: "", paybill: "", paybillAccount: "", till: "", instructions: "" },
    },
    schema: z.object({
      methods: z.object({ cod: z.boolean(), mpesa: z.boolean(), paystack: z.boolean(), invoice: z.boolean() }),
      invoiceDueDays: z.number().int().min(1).max(30),
      bank: z.object({
        bankName: z.string().trim().max(80), accountName: z.string().trim().max(80), accountNumber: z.string().trim().max(80), branch: z.string().trim().max(80), swift: z.string().trim().max(40),
        paybill: z.string().trim().max(20), paybillAccount: z.string().trim().max(40), till: z.string().trim().max(20), instructions: z.string().trim().max(500),
      }),
    }).refine((v) => Object.values(v.methods).some(Boolean), { message: "Keep at least one payment method switched on", path: ["methods"] }),
  },
  // Who gets "new seller / new order" notices. Empty = the ADMIN_NOTIFY_EMAIL setting, then every active admin.
  notifications: {
    default: { adminEmails: [] },
    schema: z.object({ adminEmails: z.array(z.string().trim().toLowerCase().email("Enter valid email addresses")).max(20) }),
  },
};

const TTL = 15000;
const cache = new Map();
const keys = () => Object.keys(DEFS);

async function get(key) {
  const def = DEFS[key];
  if (!def) throw new Error(`Unknown setting ${key}`);
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  let value = def.default;
  try {
    const row = (await query(`SELECT value FROM system_settings WHERE key = $1`, [key])).rows[0];
    if (row) {
      const parsed = def.schema.safeParse({ ...def.default, ...row.value });
      if (parsed.success) value = parsed.data;
    }
  } catch (e) {
    console.error("[settings] read failed:", e.message);
  }
  cache.set(key, { value, until: Date.now() + TTL });
  return value;
}

async function all() {
  const out = {};
  for (const k of keys()) out[k] = await get(k);
  return out;
}

async function set(key, input, actorId) {
  const def = DEFS[key];
  if (!def) throw new HttpError(404, "Unknown setting");
  const value = def.schema.parse(input);
  await query(
    `INSERT INTO system_settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), actorId ?? null]);
  cache.delete(key);
  return value;
}

const LABEL = { customers: "Customer", vendors: "Seller" };
/** Throws a friendly 403 when sign-ups are paused for this audience. */
async function assertSignupsOpen(kind) {
  const r = await get("registrations");
  if (r[kind] === false) throw new HttpError(403, `${LABEL[kind]} sign-ups are paused right now. Please check back soon or contact us.`, "signups_closed");
}

const clearCache = () => cache.clear();
module.exports = { get, all, set, keys, assertSignupsOpen, clearCache };
