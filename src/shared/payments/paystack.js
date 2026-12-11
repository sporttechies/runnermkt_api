// Paystack: the customer is sent to Paystack's secure page (card, M-Pesa, bank) and comes back to the store.
const crypto = require("crypto");
const { HttpError } = require("../http-error");

const base = () => (process.env.PAYSTACK_BASE_URL || "https://api.paystack.co").replace(/\/$/, "");
const secret = () => process.env.PAYSTACK_SECRET_KEY;
const configured = () => !!secret();

async function call(path, { method = "GET", body } = {}) {
  let r;
  try {
    r = await fetch(`${base()}${path}`, { method, headers: { Authorization: `Bearer ${secret()}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    console.error("[paystack] could not reach Paystack:", e.cause?.code || e.message);
    throw new HttpError(502, "We couldn't reach Paystack. Please try again in a moment.");
  }
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

/** Starts a payment. `amountCents` is in the currency's smallest unit (Paystack uses the same). */
async function initialize({ email, amountCents, currency, reference, callbackUrl, metadata }) {
  const r = await call("/transaction/initialize", { method: "POST", body: { email, amount: amountCents, currency, reference, callback_url: callbackUrl, metadata } });
  if (!r.data.status || !r.data.data?.authorization_url) {
    console.error("[paystack] initialize refused:", r.status, JSON.stringify(r.data).slice(0, 300));
    throw new HttpError(502, r.data.message || "Paystack didn't accept the request. Please try again.");
  }
  return { url: r.data.data.authorization_url };
}

/** -> { state: "paid" | "pending" | "failed", amountCents, receipt, currency } */
async function verify(reference) {
  const r = await call(`/transaction/verify/${encodeURIComponent(reference)}`);
  const d = r.data.data;
  if (!r.data.status || !d) return { state: "pending" };
  if (d.status === "success") return { state: "paid", amountCents: d.amount, currency: d.currency, receipt: d.id ? String(d.id) : d.reference };
  if (["failed", "abandoned", "reversed"].includes(d.status)) return { state: "failed", reason: d.gateway_response || "The payment wasn't completed." };
  return { state: "pending" };
}

/** Paystack signs the raw body with HMAC-SHA512 using the secret key. */
function validSignature(rawBody, signature) {
  if (!secret() || !rawBody || !signature) return false;
  const want = crypto.createHmac("sha512", secret()).update(rawBody).digest("hex");
  const a = Buffer.from(want), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { configured, initialize, verify, validSignature };
