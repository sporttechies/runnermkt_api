// Everything the admin console uses, mounted at /api/admin.
// Admins and owners can see the overview and the customer/seller directory; staff, audit log and settings are owner-only.
const router = require("express").Router();
const { requireRole } = require("../../shared/middleware/auth");
const overview = require("./overview.controller");
const accounts = require("./accounts.controller");
const staff = require("./staff.controller");
const audit = require("./audit.controller");
const settings = require("./settings.controller");
const sellers = require("./sellers.controller");
const ver = require("../seller/verification");
const catalogue = require("./catalogue.controller");
const orders = require("./orders.controller");
const finance = require("./finance.controller");
const eng = require("./engagement.controller");
const pays = require("./payments.controller");
const delivery = require("./delivery.controller");
const riders = require("./riders.controller");
const brands = require("./brands.controller");
const custom = require("../custom/admin.controller");

const staffOnly = requireRole("admin", "owner");
const ownerOnly = requireRole("owner");

router.get("/overview", staffOnly, overview.overview);
router.get("/accounts", staffOnly, accounts.list);
router.post("/accounts/:id/status", staffOnly, accounts.setStatus);
router.post("/accounts/:id/send-reset", staffOnly, accounts.sendReset);

router.get("/sellers", staffOnly, sellers.list);
router.get("/sellers/:id", staffOnly, sellers.get);
router.patch("/sellers/:id", staffOnly, sellers.patch);
router.get("/sellers/:id/verification", staffOnly, ver.adminGet);
router.get("/sellers/:id/verification/:kind/file", staffOnly, ver.adminFile);
router.post("/sellers/:id/verification/:kind/review", staffOnly, ver.adminReview);
router.post("/sellers/:id/verification/revoke", staffOnly, ver.adminRevoke);
router.post("/sellers/:id/status", staffOnly, sellers.setStatus);

router.get("/categories", staffOnly, catalogue.categoryList);
router.post("/categories", staffOnly, catalogue.categoryCreate);
router.patch("/categories/:id", staffOnly, catalogue.categoryUpdate);
router.delete("/categories/:id", staffOnly, catalogue.categoryDelete);
router.get("/custom-requests", staffOnly, custom.list);
router.get("/custom-requests/sellers", staffOnly, custom.sellers);
router.get("/custom-requests/:id", staffOnly, custom.get);
router.patch("/custom-requests/:id", staffOnly, custom.patch);
router.post("/custom-requests/:id/status", staffOnly, custom.setStatus);
router.get("/brands", staffOnly, brands.list);
router.post("/brands", staffOnly, brands.create);
router.patch("/brands/:id", staffOnly, brands.update);
router.delete("/brands/:id", staffOnly, brands.remove);
router.get("/products", staffOnly, catalogue.productList);
router.get("/products/:id", staffOnly, catalogue.productGet);
router.patch("/products/:id", staffOnly, catalogue.productUpdate);
router.post("/products/:id/review", staffOnly, catalogue.review);

router.get("/orders", staffOnly, orders.list);
router.get("/orders/:id", staffOnly, orders.get);
router.post("/orders/:id/seller-orders/:sellerOrderId/cancel", staffOnly, orders.cancel);
router.post("/orders/:id/seller-orders/:sellerOrderId/step", staffOnly, orders.step);
router.post("/orders/:id/step", staffOnly, orders.stepAll);
router.get("/riders", staffOnly, riders.list);
router.post("/riders", staffOnly, riders.create);
router.put("/riders/:id", staffOnly, riders.update);
router.delete("/riders/:id", staffOnly, riders.remove);
router.get("/delivery-points", staffOnly, delivery.list);
router.post("/delivery-points", staffOnly, delivery.create);
router.put("/delivery-points/:id", staffOnly, delivery.update);
router.delete("/delivery-points/:id", staffOnly, delivery.remove);

router.get("/coupons", staffOnly, eng.couponList);
router.post("/coupons", staffOnly, eng.couponCreate);
router.patch("/coupons/:id", staffOnly, eng.couponUpdate);
router.delete("/coupons/:id", staffOnly, eng.couponDelete);
router.get("/returns", staffOnly, eng.returnList);
router.post("/returns/:id/transition", staffOnly, eng.returnTransition);
router.get("/reviews", staffOnly, eng.reviewList);
router.post("/reviews/:id/status", staffOnly, eng.reviewStatus);

router.get("/payments", staffOnly, pays.list);
router.get("/payments/status", staffOnly, pays.status);
router.post("/orders/:id/payment", staffOnly, pays.markPaid);
router.post("/orders/:id/refund", staffOnly, pays.refund);

router.get("/finance", staffOnly, finance.overview);
router.get("/finance/:sellerId", staffOnly, finance.seller);
router.post("/finance/:sellerId/entries", staffOnly, finance.addEntry);

router.get("/roles", ownerOnly, staff.roles);
router.get("/staff", ownerOnly, staff.list);
router.post("/staff", ownerOnly, staff.create);
router.patch("/staff/:id", ownerOnly, staff.patch);
router.post("/staff/:id/status", ownerOnly, staff.setStatus);
router.post("/staff/:id/sign-out", ownerOnly, staff.signOut);
router.post("/staff/:id/send-link", ownerOnly, staff.sendLink);

router.get("/audit", ownerOnly, audit.list);
router.get("/audit/export", ownerOnly, audit.exportCsv);

router.get("/settings", ownerOnly, settings.list);
router.post("/settings/payments/till-image", ownerOnly, settings.tillImage);
router.put("/settings/:key", ownerOnly, settings.update);

module.exports = router;
