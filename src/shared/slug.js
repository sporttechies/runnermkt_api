const crypto = require("crypto");
const { query } = require("../config/db");

const slugify = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "item";

/** A URL-safe name that isn't used yet in `table.slug` (adds -2, -3... when taken). `db` lets it join a transaction. */
async function uniqueSlug(table, base, db = { query }) {
  const root = slugify(base);
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? root : `${root}-${i + 1}`;
    if (!(await db.query(`SELECT 1 FROM ${table} WHERE slug = $1`, [slug])).rows.length) return slug;
  }
  return `${root}-${crypto.randomBytes(3).toString("hex")}`;
}
module.exports = { slugify, uniqueSlug };
