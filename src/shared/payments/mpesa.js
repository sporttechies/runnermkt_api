// M-Pesa (Safaricom Daraja) STK push: the customer gets a prompt on their phone and enters their PIN.
// Configured with environment variables, so secrets never sit in the database.
const { HttpError } = require("../http-error");

const cfg = () => ({
  base: process.env.MPESA_BASE_URL || (process.env.MPESA_ENV === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke"),
  key: process.env.MPESA_CONSUMER_KEY, secret: process.env.MPESA_CONSUMER_SECRET, shortcode: process.env.MPESA_SHORTCODE, passkey: process.env.MPESA_PASSKEY,
  type: process.env.MPESA_TYPE === "till" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
  till: process.env.MPESA_TILL || process.env.MPESA_SHORTCODE,
  callbackBase: (process.env.MPESA_CALLBACK_BASE_URL || "").replace(/\/$/, ""), callbackSecret: process.env.MPESA_CALLBACK_SECRET,
});
const configured = () => { const c = cfg(); return !!(c.key && c.secret && c.shortcode && c.passkey && c.callbackBase && c.callbackSecret); };
const callbackUrl = () => { const c = cfg(); return `${c.callbackBase}/api/public/payments/mpesa/callback/${c.callbackSecret}`; };

/** 07xx, 01xx, +2547xx, 2547xx -> 2547xxxxxxxx. Returns null when it isn't a Kenyan mobile number. */
function normalisePhone(raw) {
  const d = String(raw || "").replace(/[^\d]/g, "");
  const m = /^(?:254|0)?([17]\d{8})$/.exec(d);
  return m ? `254${m[1]}` : null;
}

async function call(path, { method = "POST", body, token } = {}) {
  const c = cfg();
  let r;
  try {
    r = await fetch(`${c.base}${path}`, {
      method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), Authorization: token ? `Bearer ${token}` : `Basic ${Buffer.from(`${c.key}:${c.secret}`).toString("base64")}` },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    console.error("[mpesa] could not reach Safaricom:", e.cause?.code || e.message);
    throw new HttpError(502, "We couldn't reach M-Pesa. Please try again in a moment.");
  }
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
async function token() {
  const r = await call("/oauth/v1/generate?grant_type=client_credentials", { method: "GET" });
  if (!r.data.access_token) { console.error("[mpesa] token request failed:", r.status, JSON.stringify(r.data).slice(0, 200)); throw new HttpError(502, "M-Pesa isn't available right now. Please try another way to pay."); }
  return r.data.access_token;
}
const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const password = (ts) => { const c = cfg(); return Buffer.from(`${c.shortcode}${c.passkey}${ts}`).toString("base64"); };

/** Sends the prompt. `amount` is in whole shillings. Returns the CheckoutRequestID to match the result with. */
async function stkPush({ phone, amount, reference, description }) {
  const c = cfg(), ts = stamp();
  const r = await call("/mpesa/stkpush/v1/processrequest", { token: await token(), body: {
    BusinessShortCode: c.shortcode, Password: password(ts), Timestamp: ts, TransactionType: c.type, Amount: amount, PartyA: phone, PartyB: c.type === "CustomerBuyGoodsOnline" ? c.till : c.shortcode,
    PhoneNumber: phone, CallBackURL: callbackUrl(), AccountReference: String(reference).slice(0, 12), TransactionDesc: String(description || "RunnerMKT order").slice(0, 13),
  } });
  if (r.data.ResponseCode !== "0" || !r.data.CheckoutRequestID) {
    console.error("[mpesa] STK push refused:", r.status, JSON.stringify(r.data).slice(0, 300));
    throw new HttpError(502, r.data.errorMessage || r.data.CustomerMessage || "M-Pesa didn't accept the request. Check the phone number and try again.");
  }
  return { checkoutRequestId: r.data.CheckoutRequestID, merchantRequestId: r.data.MerchantRequestID };
}

/** Asks Safaricom what happened (used when the callback can't reach us, e.g. on a laptop). -> { state: "paid" | "pending" | "failed", reason } */
async function query(checkoutRequestId) {
  const c = cfg(), ts = stamp();
  const r = await call("/mpesa/stkpushquery/v1/query", { token: await token(), body: { BusinessShortCode: c.shortcode, Password: password(ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId } });
  if (r.data.ResultCode === undefined || r.data.ResultCode === null) return { state: "pending" }; // "request is being processed"
  return Number(r.data.ResultCode) === 0 ? { state: "paid" } : { state: "failed", reason: r.data.ResultDesc || "The payment wasn't completed." };
}

/** Reads a Daraja callback body. */
function parseCallback(body) {
  const cb = body?.Body?.stkCallback;
  if (!cb || !cb.CheckoutRequestID) return null;
  const items = Object.fromEntries((cb.CallbackMetadata?.Item || []).map((i) => [i.Name, i.Value]));
  return { checkoutRequestId: String(cb.CheckoutRequestID), ok: Number(cb.ResultCode) === 0, reason: cb.ResultDesc, amount: Number(items.Amount), receipt: items.MpesaReceiptNumber ? String(items.MpesaReceiptNumber) : null };
}

module.exports = { configured, normalisePhone, stkPush, query, parseCallback, callbackUrl };
