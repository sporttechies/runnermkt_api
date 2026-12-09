// Small in-memory limiter (one API instance). Counts per bucket name plus a key (default: client IP).
const buckets = new Map();

function rateLimit({ name, windowMs, max, key = (req) => req.ip, message = "Too many attempts. Please try again later." }) {
  return (req, res, next) => {
    const id = `${name}:${key(req)}`;
    const now = Date.now();
    const hit = buckets.get(id);
    if (!hit || hit.reset <= now) {
      buckets.set(id, { count: 1, reset: now + windowMs });
      return next();
    }
    hit.count += 1;
    if (hit.count > max) {
      res.set("Retry-After", String(Math.ceil((hit.reset - now) / 1000)));
      return res.status(429).json({ message });
    }
    return next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, hit] of buckets) if (hit.reset <= now) buckets.delete(k);
}, 5 * 60 * 1000).unref();

rateLimit.resetAll = () => buckets.clear();
module.exports = { rateLimit };
