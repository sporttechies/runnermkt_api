// Ordering without an account, and following an order with its number + email (mounted at /api/public).
const { z } = require("zod");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { opt } = require("../seller/shape");
const { wrap, uuid } = require("../admin/util");
const { cartBody } = require("../orders/shared");
const { createOrder } = require("../orders/place");
const actions = require("../orders/actions");

const text = (label, min, max) => z.string().trim().min(min, `Enter ${label}`).max(max);
const guestBody = cartBody.extend({
  note: opt(500),
  contact: z.object({
    name: text("your name", 2, 120),
    email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
    phone: text("a phone number", 5, 40),
  }),
  address: z.object({
    line1: text("the street address", 3, 200), line2: opt(200), city: text("the town or city", 2, 100), region: opt(100), postalCode: opt(20),
    country: text("the country", 2, 80).default("Kenya"),
  }),
});

const place = wrap(async (req, res) => {
  const b = guestBody.parse(req.body);
  const full = await createOrder({
    customerId: null, items: b.items, note: b.note, couponCode: b.couponCode, paymentMethod: b.paymentMethod, contact: b.contact,
    address: { recipient: b.contact.name, phone: b.contact.phone, ...b.address },
  });
  res.status(201).json({ data: full });
});

const lookup = z.object({ number: z.string().trim().min(3).max(30), email: z.string().trim().toLowerCase().email().max(254) });
/** Finds a guest-visible order. The same answer for "no such order" and "wrong email" so numbers can't be probed. */
async function find(body) {
  const b = lookup.safeParse(body);
  const miss = new HttpError(404, "We couldn't find an order with that number and email. Please check both and try again.", "not_found");
  if (!b.success) throw miss;
  const o = (await query(`SELECT * FROM orders WHERE upper(number) = upper($1) AND lower(contact_email) = $2`, [b.data.number, b.data.email])).rows[0];
  if (!o) throw miss;
  return o;
}

const track = wrap(async (req, res) => res.json({ data: await actions.view(await find(req.body)) }));
const cancel = wrap(async (req, res) => res.json({ data: await actions.cancelPart(await find(req.body), uuid(req.body.sellerOrderId), req.body, null) }));
const review = wrap(async (req, res) => res.json({ data: await actions.review(await find(req.body), req.body) }));
const returnReq = wrap(async (req, res) => res.status(201).json({ data: await actions.returnItems(await find(req.body), uuid(req.body.sellerOrderId), req.body) }));

const payMpesa = wrap(async (req, res) => res.json({ data: await actions.payMpesa(await find(req.body), req.body.phone) }));
const payPaystack = wrap(async (req, res) => res.json(await actions.payPaystack(await find(req.body))));
const payCheck = wrap(async (req, res) => res.json({ data: await actions.checkPayment(await find(req.body)) }));
const invoiceClaim = wrap(async (req, res) => res.json({ data: await actions.claimInvoice(await find(req.body), req.body.reference) }));

module.exports = { place, track, cancel, review, returnReq, payMpesa, payPaystack, payCheck, invoiceClaim };
