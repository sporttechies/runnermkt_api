// A request id on every response and one log line per finished request. Never logs query strings, headers or bodies
// (they can hold tokens, passwords and personal details).
const crypto = require("crypto");

function requestLog(req, res, next) {
  const id = (typeof req.headers["x-request-id"] === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(req.headers["x-request-id"])) ? req.headers["x-request-id"] : crypto.randomBytes(8).toString("hex");
  req.id = id;
  res.set("X-Request-Id", id);
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    if (process.env.NODE_ENV === "test" || process.env.LOG_REQUESTS === "false") return;
    const ms = Number((process.hrtime.bigint() - start) / 1000000n);
    if (req.path === "/api/health" || req.path === "/api/health/ready") return;
    const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 || ms > 2000 ? "warn" : "info";
    console[level === "info" ? "log" : level](`[http] ${id} ${req.method} ${req.originalUrl.split("?")[0]} ${res.statusCode} ${ms}ms${req.user ? ` user=${req.user.id}` : ""}`);
  });
  next();
}
module.exports = { requestLog };
