// Public payment endpoints: the list of ways to pay, and the calls M-Pesa and Paystack make to tell us about payments.
const crypto = require("crypto");
const { HttpError } = require("../../shared/http-error");
const { wrap } = require("../admin/util");
const core = require("./core");

const methods = wrap(async (_req, res) => { res.set("Cache-Control", "no-store"); res.json({ data: await core.availableMethods() }); });

const paystackVerify = wrap(async (req, res) => res.json(await core.verifyPaystack(req.body?.reference)));

// Safaricom does not sign callbacks, so the URL carries a secret only we and Safaricom know. We always answer 200 so they don't retry forever.
const mpesaCallback = wrap(async (req, res) => {
  const want = Buffer.from(String(process.env.MPESA_CALLBACK_SECRET || "")), got = Buffer.from(String(req.params.secret || ""));
  if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new HttpError(404, "Not found");
  try { await core.mpesaCallback(req.body); } catch (e) { console.error("[mpesa] callback failed:", e.message); }
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

const paystackWebhook = wrap(async (req, res) => {
  await core.paystackWebhook(req.rawBody, req.get("x-paystack-signature"), req.body);
  res.json({ ok: true });
});

module.exports = { methods, paystackVerify, mpesaCallback, paystackWebhook };
