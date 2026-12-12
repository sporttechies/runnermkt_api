// Checkout and "my orders" (mounted under /api/customer).
const { z } = require("zod");
const { query, pool } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const notify = require("../../shared/mail/notify");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");
const { cartBody, loadLines, summarise, orderOut, loadSellerOrders } = require("../orders/shared");
const { createOrder } = require("../orders/place");
const actions = require("../orders/actions");

const placeBody = cartBody.extend({ deliveryPointId: z.string().uuid("Choose where we should deliver"), deliveryNote: opt(200), phone: opt(40), note: opt(500) });

const place = wrap(async (req, res) => {
  const b = placeBody.parse(req.body);
  if (b.items.length === 0) throw new HttpError(400, "Your cart is empty");
  if (!req.user.emailVerified) throw new HttpError(403, "Please confirm your email address before placing an order. You can resend the email from your account page.", "email_unverified");
  const customer = (await query(`SELECT phone FROM customers WHERE account_id = $1`, [req.user.id])).rows[0];
  const phone = (b.phone || customer?.phone || "").trim();
  if (phone.length < 5) throw new HttpError(400, "Enter a phone number so the delivery team can reach you.");
  const full = await createOrder({
    customerId: req.user.id, items: b.items, note: b.note, couponCode: b.couponCode, paymentMethod: b.paymentMethod,
    contact: { name: req.user.name, email: req.user.email, phone },
    deliveryPointId: b.deliveryPointId, deliveryNote: b.deliveryNote,
  });
  // Whatever was just ordered no longer belongs in the saved cart (on any device).
  await query(`DELETE FROM cart_items WHERE account_id = $1 AND variant_id = ANY($2::uuid[])`, [req.user.id, b.items.map((i) => i.variantId)]).catch(() => {});
  res.status(201).json({ data: full });
});

// A signed-in customer sees their own orders, plus guest orders placed with the same (confirmed) email.
const MINE = `(o.customer_id = $1 OR (o.customer_id IS NULL AND $2::boolean AND lower(o.contact_email) = lower($3)))`;
const mineArgs = (req) => [req.user.id, !!req.user.emailVerified, req.user.email];

const list = wrap(async (req, res) => {
  const { rows } = await query(`SELECT o.* FROM orders o WHERE ${MINE} ORDER BY o.created_at DESC LIMIT 100`, mineArgs(req));
  const sellers = await loadSellerOrders(rows.map((o) => o.id));
  res.json({ data: rows.map((o) => orderOut(o, sellers.get(o.id) || [])) });
});

async function own(req) {
  const o = (await query(`SELECT o.* FROM orders o WHERE o.number = $4 AND ${MINE}`, [...mineArgs(req), String(req.params.number).slice(0, 30)])).rows[0];
  if (!o) throw new HttpError(404, "Order not found");
  return o;
}
const get = wrap(async (req, res) => res.json({ data: await actions.view(await own(req)) }));
const cancel = wrap(async (req, res) => res.json({ data: await actions.cancelPart(await own(req), uuid(req.params.sellerOrderId), req.body, req.user.id) }));
const review = wrap(async (req, res) => res.json({ data: await actions.review(await own(req), req.body) }));
const returnReq = wrap(async (req, res) => res.status(201).json({ data: await actions.returnItems(await own(req), uuid(req.params.sellerOrderId), req.body) }));

const payMpesa = wrap(async (req, res) => res.json({ data: await actions.payMpesa(await own(req), req.body?.phone) }));
const payPaystack = wrap(async (req, res) => res.json(await actions.payPaystack(await own(req))));
const payCheck = wrap(async (req, res) => res.json({ data: await actions.checkPayment(await own(req)) }));
const invoiceClaim = wrap(async (req, res) => res.json({ data: await actions.claimInvoice(await own(req), req.body?.reference) }));

module.exports = { place, list, get, cancel, review, returnReq, payMpesa, payPaystack, payCheck, invoiceClaim };
