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
    sendMailSafe({ to: order.contact.email, ...templates.orderConfirmation({ order }) });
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

module.exports = { orderStatusChanged, ledgerEntry, orderPlaced, orderCancelled, productSubmitted, productReviewed, sellerApplied, sellerStatusChanged, run, adminEmails, sendVerification, sendPasswordReset, sendStaffInvite };
