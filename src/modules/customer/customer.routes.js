const router = require("express").Router();
const { rateLimit } = require("../../shared/middleware/rate-limit");
const c = require("./customer.controller");
const o = require("./orders.controller");
const w = require("./wishlist.controller");
const cart = require("./cart.controller");

router.post("/register", rateLimit({ name: "customer-register", windowMs: 60 * 60 * 1000, max: 20, message: "Too many sign-ups from this network. Please try again later." }), c.register);
router.get("/me", c.customerOnly, c.me);
router.patch("/profile", c.customerOnly, c.profilePatch);
router.get("/addresses", c.customerOnly, c.addressList);
router.post("/addresses", c.customerOnly, c.addressCreate);
router.patch("/addresses/:id", c.customerOnly, c.addressUpdate);
router.delete("/addresses/:id", c.customerOnly, c.addressDelete);

router.post("/orders", c.customerOnly, rateLimit({ name: "place-order", windowMs: 60 * 1000, max: 10, message: "Too many order attempts. Please wait a minute." }), o.place);
router.get("/orders", c.customerOnly, o.list);
router.get("/orders/:number", c.customerOnly, o.get);
router.post("/orders/:number/seller-orders/:sellerOrderId/cancel", c.customerOnly, o.cancel);
router.post("/orders/:number/seller-orders/:sellerOrderId/returns", c.customerOnly, o.returnReq);
router.post("/orders/:number/reviews", c.customerOnly, o.review);
router.post("/orders/:number/pay/mpesa", c.customerOnly, rateLimit({ name: "pay-start", windowMs: 60 * 1000, max: 10, message: "Too many payment attempts. Please wait a minute." }), o.payMpesa);
router.post("/orders/:number/pay/paystack", c.customerOnly, rateLimit({ name: "pay-start", windowMs: 60 * 1000, max: 10, message: "Too many payment attempts. Please wait a minute." }), o.payPaystack);
router.post("/orders/:number/pay/check", c.customerOnly, o.payCheck);
router.post("/orders/:number/invoice/claim", c.customerOnly, o.invoiceClaim);

router.get("/wishlist", c.customerOnly, w.ids);
router.post("/wishlist/merge", c.customerOnly, w.merge);
router.put("/wishlist/:productId", c.customerOnly, w.add);
router.delete("/wishlist/:productId", c.customerOnly, w.remove);

module.exports = router;

router.get("/cart", c.customerOnly, cart.get);
router.put("/cart", c.customerOnly, cart.put);
router.post("/cart/merge", c.customerOnly, cart.merge);
