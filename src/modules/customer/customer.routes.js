const router = require("express").Router();
const { rateLimit } = require("../../shared/middleware/rate-limit");
const c = require("./customer.controller");

router.post("/register", rateLimit({ name: "customer-register", windowMs: 60 * 60 * 1000, max: 20, message: "Too many sign-ups from this network. Please try again later." }), c.register);
router.get("/me", c.customerOnly, c.me);
router.patch("/profile", c.customerOnly, c.profilePatch);
router.get("/addresses", c.customerOnly, c.addressList);
router.post("/addresses", c.customerOnly, c.addressCreate);
router.patch("/addresses/:id", c.customerOnly, c.addressUpdate);
router.delete("/addresses/:id", c.customerOnly, c.addressDelete);

module.exports = router;
