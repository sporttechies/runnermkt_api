const router = require("express").Router();
const c = require("./public.controller");
const g = require("./guest.controller");
const pay = require("../payments/public.controller");
const custom = require("../custom/public.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

// Generous: enough for a busy shopper, low enough to slow down scrapers.
router.use(rateLimit({ name: "public", windowMs: 60 * 1000, max: 240 }));
router.get("/categories", c.categories);
router.get("/brands", c.brands);
router.get("/home", c.home);
router.get("/products", c.list);
router.get("/products/:slug", c.detail);
router.get("/sellers/:slug", c.seller);
router.post("/cart", c.cart);
router.get("/delivery-points", c.deliveryPoints);
router.get("/products/:slug/reviews", c.reviews);

// Guests: place an order and follow it with the order number + email. Tighter limits, since nobody is signed in.
const place = rateLimit({ name: "guest-order", windowMs: 60 * 1000, max: 6, message: "Too many order attempts. Please wait a minute." });
const lookup = rateLimit({ name: "guest-track", windowMs: 60 * 1000, max: 20, message: "Too many look-ups. Please wait a minute." });
router.post("/orders", place, g.place);
router.post("/track", lookup, g.track);
router.post("/track/cancel", lookup, g.cancel);
router.post("/track/reviews", lookup, g.review);
router.post("/track/returns", lookup, g.returnReq);
const start = rateLimit({ name: "pay-start", windowMs: 60 * 1000, max: 10, message: "Too many payment attempts. Please wait a minute." });
router.post("/track/pay/mpesa", start, g.payMpesa);
router.post("/track/pay/paystack", start, g.payPaystack);
router.post("/track/pay/check", lookup, g.payCheck);
router.post("/track/invoice-claim", lookup, g.invoiceClaim);

// Custom curio requests: anyone may ask, so the limits are tight.
router.get("/custom-requests/item-types", custom.itemTypes);
router.post("/custom-requests", rateLimit({ name: "custom-hour", windowMs: 60 * 60 * 1000, max: 12, message: "Too many requests from this network. Please try again later." }), rateLimit({ name: "custom-min", windowMs: 60 * 1000, max: 4, message: "Please wait a minute before sending another request." }), custom.create);
router.post("/custom-requests/track", lookup, custom.track);

// Payments: what the store may offer, and the calls providers make to us.
router.get("/payment-methods", pay.methods);
router.post("/payments/mpesa/callback/:secret", pay.mpesaCallback);
router.post("/payments/paystack/webhook", pay.paystackWebhook);
router.post("/payments/paystack/verify", lookup, pay.paystackVerify);

module.exports = router;
