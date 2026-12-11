// Reviews from people who actually received the product (signed in or guest).
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");

const reviewBody = z.object({
  productId: z.string().uuid(),
  rating: z.coerce.number().int().min(1, "Choose a star rating").max(5, "Choose a star rating"),
  title: opt(80),
  body: opt(1000),
});

/** "Cora Customer" -> "Cora C." so reviews never show a full name. */
const shortName = (full) => {
  const [first, ...rest] = String(full || "").trim().split(/\s+/);
  return rest.length ? `${first} ${rest[rest.length - 1][0].toUpperCase()}.` : first || "Customer";
};

async function submitReview(order, input) {
  const b = reviewBody.parse(input);
  const got = (await query(
    `SELECT so.seller_id FROM order_items i JOIN seller_orders so ON so.id = i.seller_order_id
      WHERE so.order_id = $1 AND so.status = 'delivered' AND i.product_id = $2 LIMIT 1`, [order.id, b.productId])).rows[0];
  if (!got) throw new HttpError(409, "You can review a product once it has been delivered to you.", "not_delivered");
  try {
    const r = (await query(
      `INSERT INTO reviews (product_id, order_id, seller_id, author_name, rating, title, body) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [b.productId, order.id, got.seller_id, shortName(order.contact_name), b.rating, b.title ?? null, b.body ?? null])).rows[0];
    return r;
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "You've already reviewed this product for this order.", "already_reviewed");
    throw e;
  }
}

const reviewOut = (r) => ({ id: r.id, rating: r.rating, title: r.title, body: r.body, author: r.author_name, createdAt: r.created_at, reply: r.seller_reply, repliedAt: r.seller_replied_at });

module.exports = { reviewBody, shortName, submitReview, reviewOut };
