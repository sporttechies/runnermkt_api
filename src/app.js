require("dotenv").config({ quiet: true });
require("./config/db");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { errorHandler } = require("./shared/middleware/error-handler");
const { checkDatabaseConnection, closeDatabase } = require("./config/db");

const app = express();
// Hosting platforms sit behind one proxy; this makes req.ip the real client (used by the rate limiter).
app.set("trust proxy", 1);
app.use(helmet());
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
app.use(
  express.json({
    limit: "3mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);
app.use(require("./shared/audit").middleware);

app.get("/api/health", (_req, res) =>
  res.json({ service: "runnermkt-api", status: "ok" }),
);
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
  app.listen(port, async () => {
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
  // Cancel orders that were never paid (every 5 minutes).
  setInterval(
    () =>
      require("./modules/payments/core")
        .expireUnpaid()
        .catch((e) => console.error("[payments] expiry failed:", e.message)),
    5 * 60 * 1000,
  ).unref();
  const shutdown = async (signal) => {
    console.log(`[api] ${signal} received, shutting down`);
    await closeDatabase();
    process.exit(0);
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
module.exports = app;
