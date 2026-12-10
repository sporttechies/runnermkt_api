const router = require("express").Router();
const { rateLimit } = require("../../shared/middleware/rate-limit");
const c = require("./customer.controller");
const o = require("./orders.controller");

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

module.exports = router;
