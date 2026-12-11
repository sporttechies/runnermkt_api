// Seller app API (mounted at /api/vendor). Sellers sign in through /api/auth/login (audience "vendor").
// Pending, rejected and suspended sellers can sign in to see their status; later parts check `approvedOnly` before selling actions.
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { signToken, requireRole } = require("../../shared/middleware/auth");
const { SESSION, publicUser, createAccount } = require("../../shared/accounts");
const { uniqueSlug } = require("../../shared/slug");
const settings = require("../../shared/settings");
const cloudinary = require("../../shared/cloudinary");
const { checkImageDataUrl } = require("../../shared/image-upload");
const notify = require("../../shared/mail/notify");
const { opt, clearable, urlField, clearableUrl, sellerOut, mailOut } = require("./shape");

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    next(e);
  }
};

const registerBody = z.object({
  businessName: z.string().trim().min(2, "Enter your business name").max(120),
  contactName: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  phone: opt(40),
  password: z.string().min(8, "Use at least 8 characters").max(128),
  description: opt(2000),
  country: opt(80),
  city: opt(80),
  address: opt(300),
  websiteUrl: urlField,
  agreeTerms: z.literal(true, { error: "Please accept the seller terms to apply" }),
});

const register = wrap(async (req, res) => {
  await settings.assertSignupsOpen("vendors");
  const b = registerBody.parse(req.body);
  const client = await pool.connect();
  let account, seller;
  try {
    await client.query("BEGIN");
    account = await createAccount({ email: b.email, name: b.contactName, password: b.password, type: "vendor" }, client);
    const slug = await uniqueSlug("sellers", b.businessName, client);
    seller = (await client.query(
      `INSERT INTO sellers (account_id, slug, name, description, contact_name, contact_email, contact_phone, country, city, address, website_url, terms_agreed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now()) RETURNING *`,
      [account.id, slug, b.businessName, b.description ?? null, b.contactName, b.email, b.phone ?? null, b.country ?? null, b.city ?? null, b.address ?? null, b.websiteUrl ?? null])).rows[0];
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  notify.sellerApplied(mailOut(seller));
  notify.sendVerification(account);
  res.status(201).json({ token: signToken({ sub: account.id, role: "vendor" }, SESSION.vendor), user: publicUser(account), seller: sellerOut(seller) });
});

/** Signed in as a seller: loads their seller record into req.seller. */
const sellerOnly = (req, res, next) => requireRole("vendor")(req, res, (err) => {
  if (err) return next(err);
  query(`SELECT * FROM sellers WHERE account_id = $1`, [req.user.id]).then(({ rows }) => {
    if (!rows[0]) return next(new HttpError(403, "No seller profile on this account"));
    req.seller = rows[0];
    next();
  }, next);
});
/** For actions only approved sellers may take (adding products, shipping orders...). */
const approvedOnly = (req, _res, next) => {
  const s = req.seller.status;
  if (s === "approved") return next();
  next(new HttpError(403, s === "pending" ? "Your seller application is still being reviewed." : s === "suspended" ? "Your seller account is paused. Contact our team." : "Your seller application wasn't approved.", "seller_not_approved"));
};

const me = wrap(async (req, res) => res.json({ user: publicUser({ ...req.user, passwordSet: req.user.passwordSet }), seller: sellerOut(req.seller) }));

const profileBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: clearable(2000),
  contactName: z.string().trim().min(2).max(120),
  contactPhone: clearable(40),
  country: clearable(80),
  city: clearable(80),
  address: clearable(300),
  websiteUrl: clearableUrl,
  payoutDetails: clearable(1000),
  logoDataUrl: z.string().max(2_500_000).optional(),
  removeLogo: z.boolean().optional(),
}).partial();
const COLS = { name: "name", description: "description", contactName: "contact_name", contactPhone: "contact_phone", country: "country", city: "city", address: "address", websiteUrl: "website_url", payoutDetails: "payout_details" };

const profilePatch = wrap(async (req, res) => {
  const b = profileBody.parse(req.body);
  const sets = [], vals = [req.seller.id];
  for (const [k, col] of Object.entries(COLS)) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${col} = $${vals.length}`); }
  const oldLogo = req.seller.logo_url ? req.seller.logo_public_id : null;
  if (b.logoDataUrl) {
    checkImageDataUrl(b.logoDataUrl, { maxBytes: 1.5 * 1024 * 1024, label: "Logo" });
    const up = await cloudinary.uploadImage(b.logoDataUrl, `sellers/${req.seller.id}`);
    vals.push(up.url, up.publicId);
    sets.push(`logo_url = $${vals.length - 1}`, `logo_public_id = $${vals.length}`);
  } else if (b.removeLogo) sets.push("logo_url = NULL", "logo_public_id = NULL");
  if (!sets.length) throw new HttpError(400, "Nothing to update");
  const { rows } = await query(`UPDATE sellers SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`, vals);
  if ((b.logoDataUrl || b.removeLogo) && oldLogo) await cloudinary.deleteImage(oldLogo);
  if (b.contactName) await query(`UPDATE auth_accounts SET display_name = $2, updated_at = now() WHERE id = $1`, [req.user.id, b.contactName]);
  res.json({ seller: sellerOut(rows[0]) });
});

// The dashboard's numbers. Later parts add products, stock and orders here.
const summary = wrap(async (req, res) => {
  const [counts, low, orders, returns] = await Promise.all([
    query(`SELECT status, count(*)::int AS n FROM products WHERE seller_id = $1 GROUP BY status`, [req.seller.id]),
    query(`SELECT count(*)::int AS n FROM product_variants v JOIN products p ON p.id = v.product_id
            WHERE p.seller_id = $1 AND p.status <> 'archived' AND v.active AND v.track_stock AND v.stock <= v.low_stock_threshold`, [req.seller.id]),
    query(`SELECT status, count(*)::int AS n FROM seller_orders WHERE seller_id = $1 GROUP BY status`, [req.seller.id]),
    query(`SELECT count(*)::int AS n FROM return_requests r JOIN seller_orders so ON so.id = r.seller_order_id WHERE so.seller_id = $1 AND r.status IN ('requested','approved','received')`, [req.seller.id]),
  ]);
  res.json({ data: { seller: sellerOut(req.seller), emailVerified: req.user.emailVerified, products: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])), lowStock: low.rows[0].n, orders: Object.fromEntries(orders.rows.map((r) => [r.status, r.n])), openReturns: returns.rows[0].n, imageStorage: cloudinary.configured() } });
});

module.exports = { register, sellerOnly, approvedOnly, me, profilePatch, summary };
