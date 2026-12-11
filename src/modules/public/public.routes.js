const router = require("express").Router();
const c = require("./public.controller");
const g = require("./guest.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

// Generous: enough for a busy shopper, low enough to slow down scrapers.
router.use(rateLimit({ name: "public", windowMs: 60 * 1000, max: 240 }));
router.get("/categories", c.categories);
router.get("/home", c.home);
router.get("/products", c.list);
router.get("/products/:slug", c.detail);
router.get("/sellers/:slug", c.seller);
router.post("/cart", c.cart);
router.get("/products/:slug/reviews", c.reviews);

// Guests: place an order and follow it with the order number + email. Tighter limits, since nobody is signed in.
const place = rateLimit({ name: "guest-order", windowMs: 60 * 1000, max: 6, message: "Too many order attempts. Please wait a minute." });
const lookup = rateLimit({ name: "guest-track", windowMs: 60 * 1000, max: 20, message: "Too many look-ups. Please wait a minute." });
router.post("/orders", place, g.place);
router.post("/track", lookup, g.track);
router.post("/track/cancel", lookup, g.cancel);
router.post("/track/reviews", lookup, g.review);
router.post("/track/returns", lookup, g.returnReq);

module.exports = router;
