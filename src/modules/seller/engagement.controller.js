// A seller's returns and reviews.
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { wrap, uuid, int } = require("../admin/util");
const { applyReturnAction, listReturns } = require("../orders/returns");

const returnList = wrap(async (req, res) => {
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const r = await listReturns({ sellerId: req.seller.id, status: req.query.status, limit, offset: (page - 1) * limit });
  res.json({ total: r.total, page, pages: Math.max(1, Math.ceil(r.total / limit)), data: r.data });
});
const returnGet = wrap(async (req, res) => {
  const id = uuid(req.params.id);
  const r = (await listReturns({ sellerId: req.seller.id, limit: 200 })).data.find((x) => x.id === id);
  if (!r) throw new HttpError(404, "Return not found");
  res.json({ data: r });
});
const returnTransition = wrap(async (req, res) => {
  const done = await applyReturnAction({ returnId: uuid(req.params.id), sellerId: req.seller.id, input: req.body, actorId: req.user.id });
  notify.returnStatusChanged(done.returnId, done.status);
  res.json({ ok: true, status: done.status });
});

const reviewList = wrap(async (req, res) => {
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const total = (await query(`SELECT count(*)::int AS n FROM reviews WHERE seller_id = $1`, [req.seller.id])).rows[0].n;
  const rows = (await query(`SELECT r.*, p.name AS product_name FROM reviews r JOIN products p ON p.id = r.product_id WHERE r.seller_id = $1 ORDER BY r.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, [req.seller.id])).rows;
  res.json({ total, page, pages: Math.max(1, Math.ceil(total / limit)), data: rows.map((r) => ({
    id: r.id, productName: r.product_name, author: r.author_name, rating: r.rating, title: r.title, body: r.body, status: r.status, reply: r.seller_reply, repliedAt: r.seller_replied_at, createdAt: r.created_at })) });
});
const reviewReply = wrap(async (req, res) => {
  const b = z.object({ reply: z.string().trim().min(2, "Write your reply").max(500) }).parse(req.body);
  const r = await query(`UPDATE reviews SET seller_reply = $3, seller_replied_at = now() WHERE id = $1 AND seller_id = $2 RETURNING id`, [uuid(req.params.id), req.seller.id, b.reply]);
  if (!r.rowCount) throw new HttpError(404, "Review not found");
  res.json({ ok: true });
});

module.exports = { returnList, returnGet, returnTransition, reviewList, reviewReply };
