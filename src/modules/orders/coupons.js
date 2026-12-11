// Coupon rules. A coupon takes money off the items (never the delivery fee) and RunnerMKT pays for it:
// the seller still gets their full price, and the discount is credited to the seller's ledger on delivery.
const { HttpError } = require("../../shared/http-error");

const normalise = (code) => String(code || "").trim().toUpperCase().replace(/\s+/g, "");

const couponOut = (c) => ({
  id: c.id, code: c.code, description: c.description, kind: c.kind, value: c.value, minSubtotalCents: c.min_subtotal_cents, maxDiscountCents: c.max_discount_cents,
  maxUses: c.max_uses, usedCount: c.used_count, oncePerCustomer: c.once_per_customer, startsAt: c.starts_at, expiresAt: c.expires_at, active: c.active, createdAt: c.created_at,
});

/**
 * Checks a code against a cart total and works out the discount. `db` is a pool or a transaction client;
 * pass lock=true inside a transaction so two buyers can't use the last redemption together.
 * Throws a friendly 400 explaining why a code can't be used.
 */
async function evaluate(db, rawCode, { subtotalCents, email }, lock = false) {
  const code = normalise(rawCode);
  if (!code) throw new HttpError(400, "Enter a coupon code");
  const c = (await db.query(`SELECT * FROM coupons WHERE code = $1 ${lock ? "FOR UPDATE" : ""}`, [code])).rows[0];
  const bad = (m) => new HttpError(400, m, "coupon_invalid");
  if (!c || !c.active) throw bad("That coupon code isn't valid.");
  const now = Date.now();
  if (c.starts_at && new Date(c.starts_at).getTime() > now) throw bad("That coupon isn't active yet.");
  if (c.expires_at && new Date(c.expires_at).getTime() < now) throw bad("That coupon has expired.");
  if (c.max_uses != null && c.used_count >= c.max_uses) throw bad("That coupon has been fully used.");
  if (subtotalCents < c.min_subtotal_cents) throw bad(`Spend at least KES ${(c.min_subtotal_cents / 100).toLocaleString("en-US")} on items to use this coupon.`);
  if (c.once_per_customer && email) {
    const used = await db.query(`SELECT 1 FROM orders WHERE coupon_code = $1 AND lower(contact_email) = lower($2) LIMIT 1`, [c.code, email]);
    if (used.rowCount) throw bad("You've already used this coupon.");
  }
  let discount = c.kind === "percent" ? Math.round((subtotalCents * Math.min(c.value, 100)) / 100) : c.value;
  if (c.max_discount_cents != null) discount = Math.min(discount, c.max_discount_cents);
  discount = Math.max(0, Math.min(discount, subtotalCents));
  return { coupon: c, discountCents: discount };
}

/** Splits a discount across the sellers in an order in proportion to their items (the last one takes the rounding). */
function allocate(groups, discountCents) {
  const total = groups.reduce((n, g) => n + g.subtotalCents, 0);
  let left = discountCents;
  return groups.map((g, i) => {
    const share = i === groups.length - 1 ? left : Math.min(left, Math.floor((discountCents * g.subtotalCents) / total));
    left -= share;
    return share;
  });
}

module.exports = { normalise, couponOut, evaluate, allocate };
