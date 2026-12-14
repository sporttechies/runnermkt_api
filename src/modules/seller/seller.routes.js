const router = require("express").Router();
const { rateLimit } = require("../../shared/middleware/rate-limit");
const c = require("./seller.controller");
const p = require("./products.controller");
const ord = require("./orders.controller");
const earn = require("./earnings.controller");
const eng = require("./engagement.controller");
const custom = require("../custom/seller.controller");
const ver = require("./verification");

const { sellerOnly, approvedOnly } = c;
router.post("/register", rateLimit({ name: "seller-register", windowMs: 60 * 60 * 1000, max: 10, message: "Too many sign-ups from this network. Please try again later." }), c.register);
router.get("/me", sellerOnly, c.me);
router.get("/custom-requests", sellerOnly, approvedOnly, custom.list);
router.get("/custom-requests/:id", sellerOnly, approvedOnly, custom.get);
router.post("/custom-requests/:id/action", sellerOnly, approvedOnly, custom.act);
router.get("/verification", sellerOnly, ver.mine);
router.put("/verification/:kind", sellerOnly, ver.upload);
router.get("/summary", sellerOnly, c.summary);
router.patch("/profile", sellerOnly, c.profilePatch);

// Products. Reading works for any seller; changing needs an approved account.
router.get("/categories", sellerOnly, p.categories);
router.get("/products", sellerOnly, p.list);
router.post("/products", sellerOnly, approvedOnly, p.create);
router.get("/products/:id", sellerOnly, p.ownProduct, p.get);
router.patch("/products/:id", sellerOnly, approvedOnly, p.ownProduct, p.notInReview, p.update);
router.delete("/products/:id", sellerOnly, approvedOnly, p.ownProduct, p.remove);
router.post("/products/:id/transition", sellerOnly, approvedOnly, p.ownProduct, p.transition);

router.post("/products/:id/variants", sellerOnly, approvedOnly, p.ownProduct, p.notInReview, p.variantCreate);
router.patch("/products/:id/variants/:variantId", sellerOnly, approvedOnly, p.ownVariant, p.notInReview, p.variantUpdate);
router.delete("/products/:id/variants/:variantId", sellerOnly, approvedOnly, p.ownVariant, p.notInReview, p.variantRemove);
router.post("/products/:id/variants/:variantId/stock", sellerOnly, approvedOnly, p.ownVariant, p.stockAdjust);

router.post("/products/:id/images", sellerOnly, approvedOnly, p.ownProduct, p.notInReview, p.imageAdd);
router.delete("/products/:id/images/:imageId", sellerOnly, approvedOnly, p.ownImage, p.notInReview, p.imageRemove);
router.post("/products/:id/images/:imageId/cover", sellerOnly, approvedOnly, p.ownImage, p.notInReview, p.imageCover);

router.get("/stock", sellerOnly, p.stockList);

router.get("/orders", sellerOnly, ord.list);
router.get("/orders/:id", sellerOnly, ord.get);
router.post("/orders/:id/transition", sellerOnly, approvedOnly, ord.transition);
router.get("/earnings", sellerOnly, earn.earnings);

router.get("/returns", sellerOnly, eng.returnList);
router.get("/returns/:id", sellerOnly, eng.returnGet);
router.post("/returns/:id/transition", sellerOnly, approvedOnly, eng.returnTransition);
router.get("/reviews", sellerOnly, eng.reviewList);
router.post("/reviews/:id/reply", sellerOnly, approvedOnly, eng.reviewReply);

module.exports = router;
