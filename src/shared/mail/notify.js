// One function per thing worth telling someone about. Each one builds the email and queues it;
// none of them ever throws, so a mail problem can never break the request that triggered it.
const { query } = require("../../config/db");
const { sendMailSafe } = require("./mailer");
const templates = require("./templates");
const settings = require("../settings");
const { issue } = require("../email-tokens");

async function run(label, job) {
  try {
    await job();
  } catch (error) {
    console.error(`[notify] ${label} failed:`, error.message);
  }
}

/** Who gets admin notices: the Settings list, else ADMIN_NOTIFY_EMAIL, else every active admin and owner. */
async function adminEmails() {
  const configured = (await settings.get("notifications")).adminEmails;
  if (configured.length) return configured;
  const env = (process.env.ADMIN_NOTIFY_EMAIL || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (env.length) return env;
  const { rows } = await query(`SELECT email FROM auth_accounts WHERE account_type IN ('admin', 'owner') AND account_status = 'active'`);
  return rows.map((r) => r.email);
}

// ---- Account security (verification, password reset, staff invites) ----------------
const AUDIENCE = { customer: "customer", vendor: "vendor", admin: "staff", owner: "staff" };
const ROLE_LABEL = { admin: "admin", owner: "owner" };
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Emails a "confirm your email" link. `account` needs id, email, name and account_type (or role). */
function sendVerification(account) {
  return run("sendVerification", async () => {
    const audience = AUDIENCE[account.account_type || account.role];
    if (!audience) return;
    const token = await issue(account.id, "verify_email");
    sendMailSafe({ to: account.email, ...templates.verifyEmail({ name: account.name, url: templates.securityLink(audience, "verify", token) }) });
  });
}

function sendPasswordReset(account) {
  return run("sendPasswordReset", async () => {
    const audience = AUDIENCE[account.account_type];
    if (!audience) return;
    const token = await issue(account.id, "reset_password");
    sendMailSafe({ to: account.email, ...templates.passwordReset({ name: account.name, url: templates.securityLink(audience, "reset", token) }) });
  });
}

/** A 7-day "choose your password" link for a staff member someone else created. */
function sendStaffInvite({ account, invitedBy }) {
  return run("sendStaffInvite", async () => {
    const token = await issue(account.id, "reset_password", { ttlMs: WEEK });
    sendMailSafe({ to: account.email, ...templates.staffInvite({ name: account.name, role: ROLE_LABEL[account.account_type] || "staff", invitedBy, url: templates.securityLink("staff", "reset", token) }) });
  });
}

// ---- Sellers --------------------------------------------------------------------------
function sellerApplied(seller) {
  return run("sellerApplied", async () => {
    sendMailSafe({ to: seller.contactEmail, ...templates.sellerApplicationReceived({ seller }) });
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminNewSeller({ seller }) });
  });
}
function sellerStatusChanged(seller, outcome, note) {
  return run("sellerStatusChanged", async () => {
    const mail = templates.sellerStatus({ seller, outcome, note });
    if (mail) sendMailSafe({ to: seller.contactEmail, ...mail });
  });
}

function verificationSubmitted(seller, label) {
  return run("verificationSubmitted", async () => {
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminVerificationSubmitted({ seller, label }) });
  });
}
function verificationResult(seller, info) {
  return run("verificationResult", async () => sendMailSafe({ to: seller.contactEmail, ...templates.sellerVerification({ seller, ...info }) }));
}

// ---- Products -------------------------------------------------------------------------
function productSubmitted(product, seller) {
  return run("productSubmitted", async () => {
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminProductSubmitted({ product, seller }) });
  });
}
function productReviewed(product, seller, outcome, note) {
  return run("productReviewed", async () => {
    const mail = templates.productReviewed({ product, outcome, note });
    if (mail) sendMailSafe({ to: seller.contactEmail, ...mail });
  });
}

// ---- Orders ---------------------------------------------------------------------------
/** order: the full order (with sellerOrders). sellers: [{ id, email }] for each seller involved. */
function orderPlaced(order, sellers) {
  return run("orderPlaced", async () => {
    sendMailSafe({ to: order.contact.email, ...templates.orderConfirmation({ order, invoice: await require("../../modules/payments/core").loadInvoice({ id: order.id, payment_status: order.paymentStatus, paid_at: order.paidAt }) }) });
    for (const so of order.sellerOrders) {
      const s = sellers.find((x) => x.id === so.seller.id);
      if (s?.email) sendMailSafe({ to: s.email, ...templates.sellerNewOrder({ order, sellerOrder: so }) });
    }
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminNewOrder({ order }) });
  });
}
function orderCancelled(order, sellerOrder, by) {
  return run("orderCancelled", async () => {
    if (!sellerOrder) return;
    const email = (await query(`SELECT contact_email FROM sellers WHERE id = $1`, [sellerOrder.seller.id])).rows[0]?.contact_email;
    if (by !== "customer") sendMailSafe({ to: order.contact.email, ...templates.orderCancelled({ order, sellerOrder, by }) });
    if (by !== "seller" && email) sendMailSafe({ to: email, ...templates.orderCancelled({ order, sellerOrder, by, forSeller: true }) });
  });
}

function orderStatusChanged(order, sellerOrder, status) {
  return run("orderStatusChanged", async () => {
    const mail = templates.orderStatus({ order, sellerOrder, status });
    if (mail) sendMailSafe({ to: order.contact.email, ...mail });
  });
}
function ledgerEntry(seller, entry, balanceCents) {
  return run("ledgerEntry", async () => {
    if (seller.contactEmail) sendMailSafe({ to: seller.contactEmail, ...templates.ledgerEntry({ seller, entry, balanceCents }) });
  });
}

function reviewPosted(reviewId) {
  return run("reviewPosted", async () => {
    const r = (await query(`SELECT * FROM reviews WHERE id = $1`, [reviewId])).rows[0];
    if (!r) return;
    const product = (await query(`SELECT name FROM products WHERE id = $1`, [r.product_id])).rows[0];
    const seller = (await query(`SELECT contact_email FROM sellers WHERE id = $1`, [r.seller_id])).rows[0];
    if (seller?.contact_email) sendMailSafe({ to: seller.contact_email, ...templates.reviewPosted({ review: r, product, seller }) });
  });
}
async function loadReturn(returnId) {
  const { loadReturns } = require("../../modules/orders/returns");
  const r = (await query(`SELECT r.seller_order_id, so.seller_id, so.order_id FROM return_requests r JOIN seller_orders so ON so.id = r.seller_order_id WHERE r.id = $1`, [returnId])).rows[0];
  if (!r) return null;
  const ret = ((await loadReturns([r.seller_order_id])).get(r.seller_order_id) || []).find((x) => x.id === returnId);
  const order = (await query(`SELECT * FROM orders WHERE id = $1`, [r.order_id])).rows[0];
  const seller = (await query(`SELECT contact_email FROM sellers WHERE id = $1`, [r.seller_id])).rows[0];
  return { ret, order, seller };
}
function returnRequested(returnId) {
  return run("returnRequested", async () => {
    const d = await loadReturn(returnId);
    if (!d) return;
    if (d.seller?.contact_email) sendMailSafe({ to: d.seller.contact_email, ...templates.returnRequested(d) });
  });
}
function returnStatusChanged(returnId, status) {
  return run("returnStatusChanged", async () => {
    const d = await loadReturn(returnId);
    const mail = d && templates.returnStatus({ ...d, status });
    if (mail) sendMailSafe({ to: d.order.contact_email, ...mail });
  });
}

/** Loads an order the way templates expect it (with parts) for jobs that only know the id. */
async function fullOrder(orderId) {
  const { orderOut, loadSellerOrders } = require("../../modules/orders/shared");
  const o = (await query(`SELECT * FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o) return null;
  return orderOut(o, (await loadSellerOrders([o.id])).get(o.id) || []);
}
function paymentReceived(orderId) {
  return run("paymentReceived", async () => {
    const order = await fullOrder(orderId);
    if (!order) return;
    sendMailSafe({ to: order.contact.email, ...templates.paymentReceived({ order }) });
    for (const so of order.sellerOrders.filter((s) => s.status === "pending")) {
      const email = (await query(`SELECT contact_email FROM sellers WHERE id = $1`, [so.seller.id])).rows[0]?.contact_email;
      if (email) sendMailSafe({ to: email, ...templates.sellerPaid({ order, sellerOrder: so }) });
    }
  });
}
function invoiceClaimed(orderId) {
  return run("invoiceClaimed", async () => {
    const order = await fullOrder(orderId);
    const inv = (await query(`SELECT customer_reference, claim_method, claim_amount_cents, claim_payer FROM invoices WHERE order_id = $1`, [orderId])).rows[0];
    const to = await adminEmails();
    if (order && inv && to.length) sendMailSafe({ to, ...templates.invoiceClaimed({ order, reference: inv.customer_reference, method: inv.claim_method, amountCents: inv.claim_amount_cents, payer: inv.claim_payer }) });
  });
}
function orderExpired(orderId) {
  return run("orderExpired", async () => {
    const order = await fullOrder(orderId);
    if (order) sendMailSafe({ to: order.contact.email, ...templates.orderExpired({ order }) });
  });
}


// ---- Custom curio requests ------------------------------------------------------------
function customRequestReceived(r) {
  return run("customRequestReceived", async () => {
    sendMailSafe({ to: r.contact_email, ...templates.customRequestReceived(r) });
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminCustomRequest(r) });
  });
}
function customRequestAssigned(r) {
  return run("customRequestAssigned", async () => {
    if (r.seller_email) sendMailSafe({ to: r.seller_email, ...templates.sellerCustomRequest(r) });
  });
}
/** Tells the customer about the new stage. A seller marking it ready also tells RunnerMKT to collect it. */
function customRequestUpdated(r, { message, by } = {}) {
  return run("customRequestUpdated", async () => {
    const mail = templates.customRequestStatus(r, { message });
    if (mail) sendMailSafe({ to: r.contact_email, ...mail });
    if (by === "seller" && (r.status === "ready" || r.status === "quoted")) {
      const to = await adminEmails();
      if (to.length) sendMailSafe({ to, ...templates.adminCustomRequestSeller(r, { kind: r.status, sellerName: r.seller_name, note: r.status === "quoted" ? r.seller_note : undefined }) });
    }
  });
}
function customRequestConfirmed(r) {
  return run("customRequestConfirmed", async () => { if (r.seller_email) sendMailSafe({ to: r.seller_email, ...templates.sellerCustomConfirmed(r) }); });
}
function customRequestDeclined(r, seller, note) {
  return run("customRequestDeclined", async () => {
    const to = await adminEmails();
    if (to.length) sendMailSafe({ to, ...templates.adminCustomRequestSeller(r, { kind: "declined", sellerName: seller.name, note }) });
  });
}

module.exports = { customRequestConfirmed, customRequestReceived, customRequestAssigned, customRequestUpdated, customRequestDeclined, paymentReceived, invoiceClaimed, orderExpired, reviewPosted, returnRequested, returnStatusChanged, orderStatusChanged, ledgerEntry, orderPlaced, orderCancelled, productSubmitted, productReviewed, sellerApplied, sellerStatusChanged, verificationSubmitted, verificationResult, run, adminEmails, sendVerification, sendPasswordReset, sendStaffInvite };
