// Checks the server's settings when it starts, so a bad production setup fails loudly instead of running unsafely.
const PLACEHOLDERS = ["change-me", "changeme", "secret", "your-secret", "password"];
const isUrl = (v) => { try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; } };

/** Returns { errors, warnings } for the given environment. Pure, so it can be tested. */
function check(env = process.env) {
  const errors = [], warnings = [];
  const prod = env.NODE_ENV === "production";
  const secret = env.JWT_SECRET || "";
  if (!env.DATABASE_URL) errors.push("DATABASE_URL is missing.");
  if (!secret) errors.push("JWT_SECRET is missing.");
  else if (prod && (secret.length < 32 || PLACEHOLDERS.some((p) => secret.toLowerCase().includes(p)))) errors.push("JWT_SECRET is too weak for production. Use at least 32 random characters (for example: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\").");
  for (const k of ["STORE_URL", "VENDOR_URL", "ADMIN_URL"]) {
    if (env[k] && !isUrl(env[k])) errors.push(`${k} is not a valid web address.`);
    else if (prod && !env[k]) errors.push(`${k} is required in production (it is used in emails).`);
    else if (prod && env[k] && !env[k].startsWith("https://")) warnings.push(`${k} should start with https:// in production.`);
  }
  const origins = (env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (prod && origins.length === 0) errors.push("CORS_ORIGIN must list your store, seller and admin addresses in production, otherwise the apps cannot call the API.");
  if (origins.includes("*")) errors.push("CORS_ORIGIN must not be *. List the exact app addresses.");
  for (const o of origins) if (o !== "*" && !isUrl(o)) errors.push(`CORS_ORIGIN contains "${o}", which is not a valid web address.`);
  if (prod && origins.some((o) => /localhost|127\.0\.0\.1/.test(o))) warnings.push("CORS_ORIGIN still lists localhost.");
  if (prod && !env.RESEND_API_KEY) warnings.push("RESEND_API_KEY is not set: no emails will be sent.");
  if (env.MPESA_CONSUMER_KEY && !(env.MPESA_CALLBACK_SECRET && env.MPESA_CALLBACK_SECRET.length >= 20)) errors.push("MPESA_CALLBACK_SECRET must be at least 20 random characters when M-Pesa is set up (it protects the callback address).");
  if (env.MPESA_CONSUMER_KEY && prod && !(env.MPESA_CALLBACK_BASE_URL || "").startsWith("https://")) errors.push("MPESA_CALLBACK_BASE_URL must be a public https address of this API when M-Pesa is set up.");
  if (env.MPESA_CONSUMER_KEY && prod && env.MPESA_ENV !== "production") warnings.push("MPESA_ENV is not 'production', so M-Pesa is using the Safaricom sandbox.");
  if (env.PAYSTACK_SECRET_KEY && prod && /^sk_test_/.test(env.PAYSTACK_SECRET_KEY)) warnings.push("PAYSTACK_SECRET_KEY is a test key.");
  if (prod && env.DATABASE_SSL === "false") warnings.push("DATABASE_SSL=false: the database connection is not encrypted.");
  return { errors, warnings };
}

/** Called once at startup. Exits when something is unsafe. */
function validateOrExit(env = process.env) {
  const { errors, warnings } = check(env);
  for (const w of warnings) console.warn(`[config] warning: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`[config] ERROR: ${e}`);
    console.error("[config] Fix the settings above in your .env file and start again.");
    process.exit(1);
  }
}

module.exports = { check, validateOrExit };
