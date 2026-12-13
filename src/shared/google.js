// Verifies a "Sign in with Google" ID token without any extra package:
// the signature is checked against Google's published public keys, then the issuer, audience and expiry.
const crypto = require("crypto");
const { HttpError } = require("./http-error");

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
let cache = { keys: null, until: 0 };

const b64 = (s) => Buffer.from(s, "base64url");

async function googleKeys() {
  if (cache.keys && Date.now() < cache.until) return cache.keys;
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Google keys request failed (${res.status})`);
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 3600);
  cache = { keys: (await res.json()).keys || [], until: Date.now() + Math.min(maxAge, 24 * 3600) * 1000 };
  return cache.keys;
}

/** Returns { sub, email, emailVerified, name, picture } or throws a 401 HttpError. */
async function verifyIdToken(idToken, { clientId = process.env.GOOGLE_CLIENT_ID, now = Date.now() } = {}) {
  if (!clientId) throw new HttpError(503, "Google sign-in is not set up yet.");
  const bad = () => new HttpError(401, "We could not verify your Google sign-in. Please try again.");
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw bad();
  let header, claims;
  try { header = JSON.parse(b64(parts[0]).toString()); claims = JSON.parse(b64(parts[1]).toString()); } catch { throw bad(); }
  if (header.alg !== "RS256" || !header.kid) throw bad();
  let keys;
  try { keys = await googleKeys(); } catch { throw new HttpError(503, "Google sign-in is unavailable right now. Please try again, or use your email and password."); }
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw bad();
  const ok = crypto.createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(crypto.createPublicKey({ key: jwk, format: "jwk" }), b64(parts[2]));
  if (!ok) throw bad();
  if (!ISSUERS.includes(claims.iss) || claims.aud !== clientId || !claims.sub || !(claims.exp * 1000 > now)) throw bad();
  return { sub: String(claims.sub), email: String(claims.email || "").toLowerCase(), emailVerified: claims.email_verified === true || claims.email_verified === "true", name: claims.name || "", picture: claims.picture || null };
}

// Tests swap this for a fake so they never call Google.
const api = { verify: verifyIdToken, _resetCache: () => { cache = { keys: null, until: 0 }; } };
module.exports = api;
