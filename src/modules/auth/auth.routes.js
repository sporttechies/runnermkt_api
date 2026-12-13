const router = require("express").Router();
const c = require("./auth.controller");
const { requireAuth } = require("../../shared/middleware/auth");
const { rateLimit } = require("../../shared/middleware/rate-limit");

// Per email+IP, so one person typing the wrong password can't lock out others, and a guesser is slowed down.
const byEmail = (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`;
const loginLimit = rateLimit({ name: "login", windowMs: 15 * 60 * 1000, max: Number(process.env.LOGIN_RATE_MAX || 10), key: byEmail, message: "Too many sign-in attempts. Please wait a few minutes and try again." });
const loginIpLimit = rateLimit({ name: "login-ip", windowMs: 15 * 60 * 1000, max: Number(process.env.LOGIN_IP_RATE_MAX || 100), message: "Too many sign-in attempts. Please wait a few minutes and try again." });
const mailLimit = rateLimit({ name: "mail", windowMs: 15 * 60 * 1000, max: 20, message: "Too many requests. Please try again later." });

router.post("/login", loginIpLimit, loginLimit, c.login);
router.post("/google", loginIpLimit, c.googleSignIn);
router.get("/me", requireAuth, c.me);
router.post("/password", requireAuth, c.changePassword);
router.post("/sign-out-everywhere", requireAuth, c.signOutEverywhere);
router.post("/email/verify", mailLimit, c.verify);
router.post("/email/resend", requireAuth, c.resend);
router.post("/password/forgot", mailLimit, c.forgot);
router.post("/password/reset", mailLimit, c.reset);

module.exports = router;
