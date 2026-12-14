const { z } = require("zod");

/** Optional text: trims, turns "" into undefined, and limits the length. */
const blank = (v) => v === null || (typeof v === "string" && v.trim() === "");
const opt = (max) => z.preprocess((v) => (blank(v) ? undefined : v), z.string().trim().max(max).optional());
/** For updates: a blank value clears the field (stored as null); leaving it out keeps it. */
const clearable = (max) => z.preprocess((v) => (blank(v) ? null : v), z.string().trim().max(max).nullable().optional());
/** Optional web address; must be http(s). */
const url = () => z.string().trim().max(500).url("Enter a full web address, like https://example.com").refine((u) => /^https?:\/\//i.test(u), "The address must start with http:// or https://");
const urlField = z.preprocess((v) => (blank(v) ? undefined : v), url().optional());
const clearableUrl = z.preprocess((v) => (blank(v) ? null : v), url().nullable().optional());

const sellerOut = (v, { forAdmin = false } = {}) => ({
  id: v.id, slug: v.slug, name: v.name, description: v.description, logoUrl: v.logo_url,
  contactName: v.contact_name, contactEmail: v.contact_email, contactPhone: v.contact_phone,
  country: v.country, city: v.city, address: v.address, websiteUrl: v.website_url, payoutDetails: v.payout_details,
  isOfficial: !!v.is_official, isVerified: !!v.is_verified, status: v.status, commissionPercent: v.commission_bps / 100, approvedAt: v.approved_at, createdAt: v.created_at,
  // Sellers see the note only while it matters (a rejection or a pause).
  reviewNote: forAdmin || v.status !== "approved" ? v.review_note : null,
  ...(forAdmin ? { adminNotes: v.admin_notes, accountId: v.account_id } : {}),
});
/** What the email templates need. */
const mailOut = (v) => ({ id: v.id, name: v.name, contactName: v.contact_name, contactEmail: v.contact_email, contactPhone: v.contact_phone, city: v.city, country: v.country, websiteUrl: v.website_url });

module.exports = { opt, clearable, urlField, clearableUrl, sellerOut, mailOut };
