const router = require("express").Router();
const c = require("./public.controller");
const { rateLimit } = require("../../shared/middleware/rate-limit");

// Generous: enough for a busy shopper, low enough to slow down scrapers.
router.use(rateLimit({ name: "public", windowMs: 60 * 1000, max: 240 }));
router.get("/categories", c.categories);
router.get("/home", c.home);
router.get("/products", c.list);
router.get("/products/:slug", c.detail);
router.get("/sellers/:slug", c.seller);
router.post("/cart", c.cart);

module.exports = router;
