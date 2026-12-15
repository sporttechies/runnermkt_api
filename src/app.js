require("dotenv").config({ quiet: true });
// Refuse to start with unsafe settings (only when run directly, so tests can set their own).
if (require.main === module) require("./config/env").validateOrExit();
require("./config/db");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { errorHandler } = require("./shared/middleware/error-handler");
const { requestLog } = require("./shared/middleware/request-log");
const { rateLimit } = require("./shared/middleware/rate-limit");
const { checkDatabaseConnection, closeDatabase } = require("./config/db");

const app = express();
// Hosting platforms sit behind one proxy; this makes req.ip the real client (used by the rate limiter).
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(requestLog);
app.use(helmet());
// Private data must never be kept by browsers or shared caches. Public catalogue routes set their own short cache.
app.use(
  ["/api/auth", "/api/admin", "/api/vendor", "/api/customer"],
  (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  },
);
app.use("/api/public/track", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use("/api/public/orders", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use(
  cors({
    origin:
      process.env.CORS_ORIGIN?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) || [],
    credentials: false,
  }),
);
// 3 MB: images arrive as base64 (the apps shrink them first).
// rawBody is kept so Paystack webhook signatures can be checked.
// Verification documents (PDF or scans) may be up to 5 MB, so that one route accepts a bigger body.
app.use("/api/vendor/verification", express.json({ limit: "8mb" }));
app.use(
  express.json({
    limit: "3mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);
app.use(require("./shared/audit").middleware);

// A safety net on top of the per-route limits: one address cannot flood the API. Payment callbacks (Safaricom, Paystack) are exempt.
const apiLimit = rateLimit({
  name: "api",
  windowMs: 60 * 1000,
  max: Number(process.env.API_RATE_MAX || 1200),
  message: "Too many requests. Please slow down.",
});
app.use("/api", (req, res, next) =>
  /^\/public\/payments\/(mpesa\/callback|paystack\/webhook)/.test(req.path)
    ? next()
    : apiLimit(req, res, next),
);

app.get("/api/health", (_req, res) =>
  res.json({ service: "runnermkt-api", status: "ok" }),
);
// For load balancers and uptime monitors: is the database reachable? (No details are given away.)
app.get("/api/health/ready", async (_req, res) => {
  try {
    await checkDatabaseConnection();
    res.json({ status: "ready" });
  } catch {
    res.status(503).json({ status: "unavailable" });
  }
});
app.use("/api/auth", require("./modules/auth/auth.routes"));
app.use("/api/vendor", require("./modules/seller/seller.routes"));
app.use("/api/admin", require("./modules/admin/admin.routes"));
app.use("/api/customer", require("./modules/customer/customer.routes"));
app.get(
  "/api/public/site-status",
  require("./modules/admin/settings.controller").publicStatus,
);
app.use("/api/public", require("./modules/public/public.routes"));

app.use((_req, res) => res.status(404).json({ message: "Not found" }));
app.use(errorHandler);

if (require.main === module) {
  const port = process.env.PORT || 4100;
  const server = app.listen(port, async () => {
    console.log(`[api] RunnerMKT API listening on port ${port}`);
    try {
      const db = await checkDatabaseConnection();
      console.log(
        `[db] connected to ${db.database} at ${new Date(db.server_time).toISOString()}`,
      );
    } catch (error) {
      console.error("[db] connection failed:", error.message);
      process.exitCode = 1;
    }
  });
  // Slow-client protection (slowloris) and keep-alive that outlives typical proxy timeouts.
  server.headersTimeout = 20 * 1000;
  server.requestTimeout = 60 * 1000;
  server.keepAliveTimeout = 65 * 1000;
  // Cancel orders that were never paid (every 5 minutes).
  setInterval(
    () =>
      require("./modules/payments/core")
        .expireUnpaid()
        .catch((e) => console.error("[payments] expiry failed:", e.message)),
    5 * 60 * 1000,
  ).unref();

  let closing = false;
  const shutdown = async (signal, code = 0) => {
    if (closing) return;
    closing = true;
    console.log(`[api] ${signal} received, finishing open requests`);
    setTimeout(() => {
      console.error("[api] shutdown took too long, exiting");
      process.exit(code || 1);
    }, 10 * 1000).unref();
    server.close(async () => {
      try {
        await closeDatabase();
      } catch (e) {
        console.error("[db] error while closing:", e.message);
      }
      process.exit(code);
    });
    server.closeIdleConnections?.();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  // A bug in one request must not leave the process half broken: log it, then restart cleanly (the host restarts it).
  process.on("unhandledRejection", (reason) => {
    console.error("[api] unhandled rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("[api] uncaught exception:", error);
    shutdown("uncaughtException", 1);
  });
}
module.exports = app;
