// HTML email templates. Every piece of user-supplied text goes through esc().
// Colours match the apps: blue #e4222a, green #17633e, lime #e4222a, navy #102331.

const esc = (value) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const storeUrl = () => (process.env.STORE_URL || "http://localhost:3100").replace(/\/$/, "");
const vendorUrl = () => (process.env.VENDOR_URL || "http://localhost:3101").replace(/\/$/, "");
const adminUrl = () => (process.env.ADMIN_URL || "http://localhost:3102").replace(/\/$/, "");

function layout({ preheader, heading, bodyHtml, cta }) {
  const base = storeUrl();
  const logo = base.startsWith("https://")
    ? `<img src="${base}/logo.png" alt="RunnerMKT" height="40" style="display:block;height:40px;width:auto;border:0">`
    : `<span style="font-size:22px;font-weight:900;color:#e4222a">RunnerMKT</span>`;
  const button = cta
    ? `<p style="margin:28px 0 0"><a href="${esc(cta.href)}" style="display:inline-block;background:#e4222a;color:#ffffff;font-weight:800;text-decoration:none;padding:14px 26px;border-radius:10px;font-size:15px">${esc(cta.label)}</a></p>`
    : "";
  return `<!doctype html><html><body style="margin:0;background:#f4f7f8;font-family:Segoe UI,Arial,sans-serif;color:#102331">
<span style="display:none;max-height:0;overflow:hidden">${esc(preheader || "")}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7f8;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="padding:24px 32px;border-bottom:4px solid #e4222a">${logo}</td></tr>
<tr><td style="padding:32px">
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;color:#102331">${esc(heading)}</h1>
<div style="font-size:15px;line-height:1.65;color:#334155">${bodyHtml}</div>${button}
</td></tr>
<tr><td style="padding:20px 32px;background:#f8fafc;font-size:12px;color:#94a3b8">RunnerMKT &middot; Sports apparel and equipment, from sellers you can trust</td></tr>
</table></td></tr></table></body></html>`;
}

function detailsTable(rows) {
  const lines = rows
    .filter((r) => r)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([label, value]) => `<tr><td style="padding:8px 0;color:#64748b;width:38%;vertical-align:top">${esc(label)}</td><td style="padding:8px 0;font-weight:600;color:#102331">${esc(value)}</td></tr>`)
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0">${lines}</table>`;
}

// Which app a security link opens, by audience.
const appBase = { customer: storeUrl, vendor: vendorUrl, staff: adminUrl };
const securityLink = (audience, kind, token) => `${appBase[audience]()}${kind === "verify" ? "/verify-email" : "/reset-password"}?token=${encodeURIComponent(token)}`;

function verifyEmail({ name, url }) {
  return {
    subject: "Confirm your email address",
    html: layout({
      preheader: "One quick step to confirm your email.",
      heading: `Confirm your email, ${name}`,
      bodyHtml: `<p>Please confirm this is your email address so we can reach you about your account and orders. The link works for 3 days.</p><p style="color:#5b6b78;font-size:13px">If you didn't create an account, you can ignore this email.</p>`,
      cta: { label: "Confirm my email", href: url },
    }),
    text: `Confirm your email: ${url}\n\nThe link works for 3 days. If you didn't create an account, ignore this email.`,
  };
}

function passwordReset({ name, url }) {
  return {
    subject: "Reset your password",
    html: layout({
      preheader: "Use this link to choose a new password.",
      heading: `Reset your password, ${name}`,
      bodyHtml: `<p>We got a request to reset your password. Use the button below to choose a new one. The link works for 1 hour and can be used once.</p><p style="color:#5b6b78;font-size:13px">If you didn't ask for this, you can ignore this email. Your password won't change.</p>`,
      cta: { label: "Choose a new password", href: url },
    }),
    text: `Reset your password: ${url}\n\nThe link works for 1 hour. If you didn't ask for this, ignore this email.`,
  };
}

function staffInvite({ name, role, url, invitedBy }) {
  return {
    subject: "Your RunnerMKT staff account",
    html: layout({
      preheader: "Set your password to get started.",
      heading: `Welcome, ${name}`,
      bodyHtml: `<p>${invitedBy ? `${esc(invitedBy)} has` : "You have been"} set up a RunnerMKT staff account for you (${esc(role)}). Use the button below to choose your password. The link works for 7 days and can be used once.</p><p style="color:#5b6b78;font-size:13px">If the link has expired, ask the person who invited you to send a new one.</p>`,
      cta: { label: "Set my password", href: url },
    }),
    text: `A RunnerMKT staff account (${role}) was set up for you. Choose your password: ${url}\n\nThe link works for 7 days.`,
  };
}

function sellerApplicationReceived({ seller: v }) {
  return {
    subject: "We received your seller application",
    html: layout({
      preheader: "Thanks for applying to sell on RunnerMKT.",
      heading: "Application received",
      bodyHtml: `<p>Thanks for applying to sell on RunnerMKT with <strong>${esc(v.name)}</strong>. Our team will review your application and email you once there is a decision. You can sign in to your seller app at any time to check the status.</p>`,
      cta: { label: "Open seller app", href: vendorUrl() },
    }),
    text: `We received your seller application for ${v.name}. ${vendorUrl()}`,
  };
}

function adminNewSeller({ seller: v }) {
  return {
    subject: `New seller application: ${v.name}`,
    html: layout({
      preheader: `${v.name} applied to sell on RunnerMKT.`,
      heading: "A seller applied",
      bodyHtml: detailsTable([["Business", v.name], ["Contact", `${v.contactName} (${v.contactEmail})`], ["Phone", v.contactPhone || "-"], ["Location", [v.city, v.country].filter(Boolean).join(", ") || "-"], ["Website", v.websiteUrl || "-"]]),
      cta: { label: "Review application", href: `${adminUrl()}/sellers/${v.id}` },
    }),
    text: `${v.name} applied to sell on RunnerMKT. ${adminUrl()}/sellers/${v.id}`,
  };
}

function sellerStatus({ seller: v, outcome, note }) {
  const copy = {
    approved: ["You're approved to sell", "Your seller application was approved. You can now add products; each new product is checked by our team before it goes live."],
    rejected: ["About your seller application", "We aren't able to approve your seller application right now."],
    suspended: ["Your seller account is paused", "Your seller account has been paused and your products are hidden from the store until further notice."],
    reinstated: ["Your seller account is active again", "Your seller account is active again and your published products are visible in the store."],
  }[outcome];
  if (!copy) return null;
  return {
    subject: `${copy[0]} - ${v.name}`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}`,
      cta: { label: "Open seller app", href: vendorUrl() },
    }),
    text: `${copy[0]}. ${copy[1]}${note ? ` Note: ${note}` : ""} ${vendorUrl()}`,
  };
}

function adminVerificationSubmitted({ seller: v, label }) {
  return {
    subject: `Verification document to review: ${v.name}`,
    html: layout({ preheader: `${v.name} uploaded ${label}.`, heading: "A document is waiting for review", bodyHtml: `<p>${esc(v.name)} uploaded: <strong>${esc(label)}</strong>.</p>`, cta: { label: "Open admin", href: adminUrl() } }),
    text: `${v.name} uploaded ${label}. ${adminUrl()}`,
  };
}
function sellerVerification({ seller: v, outcome, label, note }) {
  const copy = {
    verified: ["You're a verified seller", "Both of your documents were accepted. Shoppers now see a \"Verified seller\" badge on your products and shop page."],
    rejected: ["A document needs another look", `We couldn't accept your ${label || "document"}. Please upload a clearer or correct copy.`],
    revoked: ["Your verified badge was removed", "Your verified seller badge has been removed. Please upload your documents again."],
  }[outcome];
  return {
    subject: `${copy[0]} - ${v.name}`,
    html: layout({ preheader: copy[1], heading: copy[0], bodyHtml: `<p>${esc(copy[1])}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}`, cta: { label: "Open seller app", href: vendorUrl() } }),
    text: `${copy[0]}. ${copy[1]}${note ? ` Note: ${note}` : ""} ${vendorUrl()}`,
  };
}

function adminProductSubmitted({ product: p, seller: v }) {
  return {
    subject: `Product submitted for review: ${p.name}`,
    html: layout({
      preheader: `${v.name} submitted ${p.name}.`,
      heading: "A product needs review",
      bodyHtml: detailsTable([["Product", p.name], ["Seller", v.name], ["Options", String(p.variants.length)]]),
      cta: { label: "Review product", href: `${adminUrl()}/products/${p.id}` },
    }),
    text: `${v.name} submitted ${p.name}. ${adminUrl()}/products/${p.id}`,
  };
}

function productReviewed({ product: p, outcome, note }) {
  const copy = {
    published: ["Your product is live", `${p.name} was approved and is now visible in the store.`],
    sent_back: ["Changes needed on your product", `${p.name} needs a few changes before it can go live. It's back in your drafts; fix it and submit it again.`],
    unpublished: ["Your product was taken down", `${p.name} has been hidden from the store.`],
  }[outcome];
  if (!copy) return null;
  return {
    subject: `${copy[0]}: ${p.name}`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${note ? `<p><strong>Note from our team:</strong> ${esc(note)}</p>` : ""}`,
      cta: { label: "Open seller app", href: `${vendorUrl()}/products/${p.id}` },
    }),
    text: `${copy[0]}. ${copy[1]}${note ? ` Note: ${note}` : ""} ${vendorUrl()}/products/${p.id}`,
  };
}

/** Signed-in customers open their order in their account; guests get a link that finds it by number + email. */
const orderLink = (order) => (order.guest ? `${storeUrl()}/track?number=${encodeURIComponent(order.number)}&email=${encodeURIComponent(order.contact.email)}` : `${storeUrl()}/orders/${order.number}`);
const money = (cents, cur) => `${cur} ${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const itemRows = (items, cur) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0;font-size:14px">${items.map((i) =>
  `<tr><td style="padding:6px 0;border-bottom:1px solid #eef2f5">${esc(i.name)}<br><span style="color:#64748b;font-size:12px">${esc(i.label)} &times; ${i.quantity}</span></td><td align="right" style="padding:6px 0;border-bottom:1px solid #eef2f5;white-space:nowrap">${esc(money(i.lineTotalCents, cur))}</td></tr>`).join("")}</table>`;
const addressText = (a) => [a.recipient, a.line1, a.line2, [a.city, a.region].filter(Boolean).join(", "), a.country, a.phone].filter(Boolean).join(", ");

const bankLines = (bank) => [
  bank.bankName && ["Bank", bank.bankName], bank.accountName && ["Account name", bank.accountName], bank.accountNumber && ["Account number", bank.accountNumber], bank.branch && ["Branch", bank.branch], bank.swift && ["SWIFT code", bank.swift],
  bank.paybill && ["M-Pesa paybill", bank.paybill], bank.paybill && bank.paybillAccount && ["Paybill account", bank.paybillAccount], bank.till && ["M-Pesa till", bank.till],
].filter(Boolean);

function orderConfirmation({ order, invoice }) {
  const parts = order.sellerOrders.map((so) => `<p style="margin:18px 0 0"><strong>Sold by ${esc(so.seller.name)}</strong></p>${itemRows(so.items, order.currency)}`).join("");
  const m = order.paymentMethod;
  const pickup = order.deliveryPoint?.type === "pickup";
  const how = m === "cod" ? `You'll pay <strong>${pickup ? "when you collect it" : "on delivery"}</strong>.`
    : m === "invoice" ? `Your invoice <strong>${esc(invoice?.number || "")}</strong> is below. We'll process your order as soon as we receive your payment${invoice?.dueAt ? ` (please pay by ${esc(new Date(invoice.dueAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }))})` : ""}.`
    : "Please complete your payment to get your order moving. Unpaid orders are cancelled after a while.";
  const bank = m === "invoice" && invoice ? detailsTable([...bankLines(invoice.bank), ["Pay exactly", money(order.totalCents, order.currency)], ["Use as reference", order.number], invoice.bank.instructions ? ["Note", invoice.bank.instructions] : null]) : "";
  return {
    subject: `Order ${order.number} received`,
    html: layout({
      preheader: m === "cod" ? `We've sent your order to ${order.sellerOrders.length === 1 ? "the seller" : "the sellers"}.` : "One more step: payment.",
      heading: `Thanks for your order, ${order.contact.name.split(" ")[0]}`,
      bodyHtml: `<p>Your order <strong>${esc(order.number)}</strong> has been received. ${how}</p>${bank}${parts}
        ${detailsTable([order.discountCents ? [`Coupon ${order.couponCode}`, `- ${money(order.discountCents, order.currency)}`] : null, ["Delivery", order.shippingCents ? money(order.shippingCents, order.currency) : "Free"], [m === "cod" ? "Total to pay" : "Total", money(order.totalCents, order.currency)], [pickup ? "Collect from" : "Deliver to", order.deliveryPoint?.name || addressText(order.shipTo)], order.shipTo.line2 ? ["Delivery note", order.shipTo.line2] : null])}`,
      cta: { label: m === "cod" ? "View my order" : m === "invoice" ? "View my invoice" : "Pay now", href: orderLink(order) },
    }),
    text: `Order ${order.number} received. Total: ${money(order.totalCents, order.currency)}. ${m === "invoice" && invoice ? `Invoice ${invoice.number}. ${bankLines(invoice.bank).map(([k, v]) => `${k}: ${v}`).join("; ")}. ` : ""}${orderLink(order)}`,
  };
}

function paymentReceived({ order }) {
  return {
    subject: `Payment received for order ${order.number}`,
    html: layout({
      preheader: "Thank you. The seller can now start on your order.",
      heading: "We received your payment",
      bodyHtml: `<p>Thank you! We received your payment for order <strong>${esc(order.number)}</strong>. The sellers have been told and will start on your order.</p>${detailsTable([["Order", order.number], ["Paid", money(order.totalCents, order.currency)]])}`,
      cta: { label: "View my order", href: orderLink(order) },
    }),
    text: `Payment received for order ${order.number}. ${orderLink(order)}`,
  };
}
function sellerPaid({ order, sellerOrder: so }) {
  return {
    subject: `Order ${order.number} is paid`,
    html: layout({ preheader: "You can confirm it now.", heading: "This order is paid", bodyHtml: `<p>The customer paid RunnerMKT for order <strong>${esc(order.number)}</strong>, so you can confirm it and get it ready. RunnerMKT will pay you your share after delivery.</p>${detailsTable([["Your items and delivery", money(so.subtotalCents + so.shippingCents, order.currency)]])}`, cta: { label: "Open order", href: `${vendorUrl()}/orders/${so.id}` } }),
    text: `Order ${order.number} is paid. ${vendorUrl()}/orders/${so.id}`,
  };
}
function invoiceClaimed({ order, reference, method, amountCents, payer }) {
  const how = method === "mpesa" ? "M-Pesa" : method === "bank" ? "Bank transfer" : null;
  return {
    subject: `Customer says order ${order.number} is paid`,
    html: layout({ preheader: "Please check and confirm.", heading: "A customer says they paid an invoice", bodyHtml: `${detailsTable([["Order", order.number], ["Customer", order.contact.name], ["Amount", money(order.totalCents, order.currency)], ["Their reference", reference], ...(how ? [["Paid by", how]] : []), ...(amountCents ? [["Amount they say they paid", money(amountCents, order.currency)]] : []), ...(payer ? [["Paid from (name / phone)", payer]] : [])])}<p>Check your bank, paybill or till, then confirm the payment in the admin console.</p>`, cta: { label: "Open payments", href: `${adminUrl()}/payments` } }),
    text: `Order ${order.number}: ${how ? how + ", " : ""}customer reference ${reference}${amountCents ? `, amount ${money(amountCents, order.currency)}` : ""}${payer ? `, from ${payer}` : ""}. ${adminUrl()}/payments`,
  };
}
function orderExpired({ order }) {
  return {
    subject: `Order ${order.number} was cancelled`,
    html: layout({ preheader: "We didn't receive the payment in time.", heading: "Your order was cancelled", bodyHtml: `<p>We didn't receive the payment for order <strong>${esc(order.number)}</strong> in time, so we cancelled it and put the items back on the shelf.</p><p>If you already paid, please reply to this email or contact us with your payment details and we'll sort it out straight away.</p>`, cta: { label: "Back to the shop", href: storeUrl() } }),
    text: `Order ${order.number} was cancelled because we didn't receive the payment in time.`,
  };
}

function sellerNewOrder({ order, sellerOrder: so }) {
  return {
    subject: `New order ${order.number}`,
    html: layout({
      preheader: `A customer ordered from ${so.seller.name}.`,
      heading: "You have a new order",
      bodyHtml: `${itemRows(so.items, order.currency)}${detailsTable([["Order", order.number], ["Your items total", money(so.subtotalCents, order.currency)]])}<p>Please confirm the order in the seller app, then bring the items to RunnerMKT. We pack and deliver them to the customer.</p>`,
      cta: { label: "Open order", href: `${vendorUrl()}/orders/${so.id}` },
    }),
    text: `New order ${order.number} for ${money(so.totalCents, order.currency)}. ${vendorUrl()}/orders/${so.id}`,
  };
}

function adminNewOrder({ order }) {
  return {
    subject: `New order ${order.number}`,
    html: layout({
      preheader: `${order.contact.name} placed an order.`,
      heading: "A new order was placed",
      bodyHtml: detailsTable([["Order", order.number], ["Customer", order.contact.name], ["Total", money(order.totalCents, order.currency)], ["Sellers", order.sellerOrders.map((s) => s.seller.name).join(", ")]]),
      cta: { label: "View order", href: `${adminUrl()}/orders/${order.id}` },
    }),
    text: `New order ${order.number} (${money(order.totalCents, order.currency)}). ${adminUrl()}/orders/${order.id}`,
  };
}

function orderCancelled({ order, sellerOrder: so, by, forSeller }) {
  const who = { customer: "the customer", seller: "the seller", admin: "RunnerMKT", system: "RunnerMKT because the payment was not received in time" }[by] || "someone";
  return {
    subject: `Order ${order.number} cancelled${forSeller ? "" : ` (${so.seller.name})`}`,
    html: layout({
      preheader: `${so.seller.name}'s part of order ${order.number} was cancelled.`,
      heading: forSeller ? "An order was cancelled" : "Part of your order was cancelled",
      bodyHtml: `<p>${forSeller ? `Order <strong>${esc(order.number)}</strong> was cancelled by ${who}.` : `The items from <strong>${esc(so.seller.name)}</strong> in order <strong>${esc(order.number)}</strong> were cancelled by ${who}. Nothing is owed for them.`}</p>${itemRows(so.items, order.currency)}${so.cancelReason ? `<p><strong>Reason:</strong> ${esc(so.cancelReason)}</p>` : ""}`,
      cta: forSeller ? { label: "Open order", href: `${vendorUrl()}/orders/${so.id}` } : { label: "View my order", href: orderLink(order) },
    }),
    text: `Order ${order.number} (${so.seller.name}) was cancelled by ${who}.`,
  };
}

function orderStatus({ order, sellerOrder: so, status }) {
  const pickup = order.deliveryPoint?.type === "pickup";
  const where = order.deliveryPoint?.name ? ` (${order.deliveryPoint.name})` : "";
  const copy = {
    confirmed: ["Your order was confirmed", `${so.seller.name} confirmed your order and will bring it to RunnerMKT for packing.`],
    out_for_delivery: pickup ? ["Your order is ready for pickup", `Your order is packed and waiting for you${where}.`] : ["Your order is on its way", `RunnerMKT is delivering your order${where}.`],
    delivered: pickup ? ["Thanks for collecting your order", "We hope you enjoy it. You can now rate your items."] : ["Your order was delivered", "Thank you for shopping with us! You can now rate your items."],
  }[status];
  if (!copy) return null;
  return {
    subject: `${copy[0]} (${order.number})`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${itemRows(so.items, order.currency)}${detailsTable([["Order", order.number], status === "out_for_delivery" && order.paymentMethod === "cod" && order.paymentStatus !== "paid" ? ["Please pay", money(order.totalCents, order.currency)] : null])}`,
      cta: { label: "View my order", href: orderLink(order) },
    }),
    text: `${copy[0]} (${order.number}). ${copy[1]} ${orderLink(order)}`,
  };
}

function ledgerEntry({ seller, entry, balanceCents }) {
  const label = { payment_in: "We recorded your payment", payment_out: "We recorded a payment to you", adjustment: "Your account was adjusted" }[entry.kind];
  const m = (c) => `KES ${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const state = balanceCents === 0 ? "Your account is settled." : balanceCents < 0 ? `You now owe RunnerMKT ${m(balanceCents)}.` : `RunnerMKT now owes you ${m(balanceCents)}.`;
  return {
    subject: `${label}: ${m(entry.amountCents)}`,
    html: layout({
      preheader: state,
      heading: label,
      bodyHtml: `${detailsTable([["Amount", m(entry.amountCents)], ["Reference", entry.reference], ["Note", entry.note]])}<p><strong>${esc(state)}</strong></p>`,
      cta: { label: "See my earnings", href: `${vendorUrl()}/earnings` },
    }),
    text: `${label}: ${m(entry.amountCents)}. ${state} ${vendorUrl()}/earnings`,
  };
}


function reviewPosted({ review: r, product, seller }) {
  return {
    subject: `New ${r.rating}-star review on ${product.name}`,
    html: layout({
      preheader: `${r.author_name} left a review.`,
      heading: "You have a new review",
      bodyHtml: `<p><strong>${esc(product.name)}</strong> got ${r.rating} out of 5 stars from ${esc(r.author_name)}.</p>${r.title ? `<p><strong>${esc(r.title)}</strong></p>` : ""}${r.body ? `<p>${esc(r.body)}</p>` : ""}<p>You can reply publicly from the seller app.</p>`,
      cta: { label: "Open reviews", href: `${vendorUrl()}/reviews` },
    }),
    text: `${r.rating}/5 on ${product.name} from ${r.author_name}. ${vendorUrl()}/reviews`,
  };
}

function returnRequested({ ret, order, seller }) {
  return {
    subject: `Return requested on order ${order.number}`,
    html: layout({
      preheader: `${order.contact_name} wants to return items.`,
      heading: "A customer asked to return items",
      bodyHtml: `${itemRows(ret.items, order.currency)}${detailsTable([["Order", order.number], ["Reason", ret.reasonLabel], ["Details", ret.details], ["Refund if accepted", money(ret.refundCents, order.currency)]])}<p>Please approve or decline it in the seller app.</p>`,
      cta: { label: "Open return", href: `${vendorUrl()}/returns/${ret.id}` },
    }),
    text: `Return requested on ${order.number} (${ret.reasonLabel}). ${vendorUrl()}/returns/${ret.id}`,
  };
}

function returnStatus({ ret, order, status }) {
  const copy = {
    approved: ["Your return was approved", "The seller accepted your return. Please hand the items back as the seller arranges."],
    rejected: ["Your return was declined", "The seller could not accept this return."],
    received: ["We got your returned items", "The seller received the items back. Your refund is next."],
    refunded: ["Your refund is on its way", "The seller refunded your return."],
  }[status];
  if (!copy) return null;
  return {
    subject: `${copy[0]} (${order.number})`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${itemRows(ret.items, order.currency)}${ret.responseNote ? `<p><strong>Note from the seller:</strong> ${esc(ret.responseNote)}</p>` : ""}${detailsTable([["Order", order.number], ["Refund", status === "rejected" ? "" : money(ret.refundCents, order.currency)]])}`,
      cta: { label: "View my order", href: orderLink({ guest: !order.customer_id, number: order.number, contact: { email: order.contact_email } }) },
    }),
    text: `${copy[0]} (${order.number}). ${copy[1]}`,
  };
}


// ---- Custom curio requests -------------------------------------------------------------
const ITEM_LABELS = { bracelet: "Bracelet", necklace: "Necklace", anklet: "Anklet", keyring: "Key ring", earrings: "Earrings", other: "Something else" };
const crTrack = (r) => `${storeUrl()}/custom/track?number=${encodeURIComponent(r.number)}&email=${encodeURIComponent(r.contact_email)}`;
const crSummary = (r) => detailsTable([["Request", r.number], ["Item", `${ITEM_LABELS[r.item_type] || r.item_type} x ${r.quantity}`]]);
const quote = (r) => `<div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #e4222a;white-space:pre-wrap">${esc(r.description)}</div>`;

function customRequestReceived(r) {
  return {
    subject: `We received your custom request ${r.number}`,
    html: layout({
      preheader: "Thank you. We will contact you soon to confirm the details.",
      heading: `Thank you, ${r.contact_name.split(" ")[0]}`,
      bodyHtml: `<p>We received your request for a custom piece. Our team will contact you within one working day to confirm the design and the price. Once everything is agreed, a custom piece usually takes about <strong>${r.estimated_days} days</strong> to make.</p>${crSummary(r)}<p><strong>What you wrote</strong></p>${quote(r)}${r.image_url ? `<p>Your reference picture is attached to the request.</p>` : ""}<p>Keep this email: your request number is <strong>${esc(r.number)}</strong>.</p>`,
      cta: { label: "Follow my request", href: crTrack(r) },
    }),
    text: `We received your custom request ${r.number}. We will contact you within one working day. ${crTrack(r)}`,
  };
}
function adminCustomRequest(r) {
  return {
    subject: `New custom request ${r.number}`,
    html: layout({
      preheader: `${r.contact_name} wants a custom ${r.item_type}.`,
      heading: "A customer asked for a custom piece",
      bodyHtml: `${detailsTable([["Request", r.number], ["Item", `${ITEM_LABELS[r.item_type] || r.item_type} x ${r.quantity}`], ["Customer", r.contact_name], ["Email", r.contact_email], ["Phone", r.contact_phone], ["Country", r.country], ["Language", r.language]])}${quote(r)}${r.image_url ? `<p><a href="${esc(r.image_url)}">Open reference picture</a></p>` : ""}`,
      cta: { label: "Open request", href: `${adminUrl()}/custom/${r.id}` },
    }),
    text: `New custom request ${r.number} from ${r.contact_name}. ${adminUrl()}/custom/${r.id}`,
  };
}
function customRequestStatus(r, { message } = {}) {
  const days = `about ${r.estimated_days} day${r.estimated_days === 1 ? "" : "s"}`;
  const copy = {
    contacted: ["We are in touch about your custom piece", "Our team has a question or update for you."],
    confirmed: ["Your custom piece is confirmed", `The design and price are confirmed${r.price_cents != null ? `: ${money(Number(r.price_cents), "KES")}` : ""}. Our craftsperson is starting now and it should be ready in ${days}.`],
    in_progress: ["We have started making your piece", `Your custom piece is being made now. It should be ready in ${days}.`],
    ready: ["Your custom piece is ready", "It is ready. We will contact you to arrange delivery in Iten or pickup from our station."],
    completed: ["Your custom piece was delivered", "Thank you for choosing RunnerMKT. We hope you love it."],
    cancelled: ["Your custom request was cancelled", "This request was cancelled. Contact us if you would like to start a new one."],
  }[r.status];
  if (!copy) return null;
  return {
    subject: `${copy[0]} (${r.number})`,
    html: layout({
      preheader: copy[1],
      heading: copy[0],
      bodyHtml: `<p>${esc(copy[1])}</p>${message ? `<div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #17633e;white-space:pre-wrap">${esc(message)}</div>` : ""}${crSummary(r)}`,
      cta: { label: "Follow my request", href: crTrack(r) },
    }),
    text: `${copy[0]} (${r.number}). ${copy[1]}${message ? ` ${message}` : ""} ${crTrack(r)}`,
  };
}
function sellerCustomConfirmed(r) {
  return {
    subject: `Go ahead: ${r.number} is confirmed`,
    html: layout({
      preheader: "The customer agreed. You can start making it.",
      heading: "Go ahead and make it",
      bodyHtml: `${detailsTable([["Request", r.number], ["Your price", r.seller_price_cents != null ? money(Number(r.seller_price_cents), "KES") : ""], ["Ready within", `${r.seller_days || r.estimated_days} days`]])}<p>RunnerMKT confirmed the price with the customer. Please open the request, press <strong>Accept and start making</strong>, and bring the finished piece to RunnerMKT.</p>`,
      cta: { label: "Open request", href: `${vendorUrl()}/custom/${r.id}` },
    }),
    text: `Go ahead: ${r.number} is confirmed. ${vendorUrl()}/custom/${r.id}`,
  };
}
function sellerCustomRequest(r) {
  return {
    subject: `Custom piece to make: ${r.number}`,
    html: layout({
      preheader: `RunnerMKT asked you to make a custom ${r.item_type}.`,
      heading: "A custom piece for you to make",
      bodyHtml: `${detailsTable([["Request", r.number], ["Item", `${ITEM_LABELS[r.item_type] || r.item_type} x ${r.quantity}`], ["Ready within", `${r.estimated_days} days`]])}<p><strong>The design</strong></p>${quote({ description: r.english_brief || r.description })}${r.image_url ? `<p><a href="${esc(r.image_url)}">Open the reference picture</a></p>` : ""}<p>Please accept it in the seller app, and bring the finished piece to RunnerMKT. We handle delivery.</p>`,
      cta: { label: "Open request", href: `${vendorUrl()}/custom/${r.id}` },
    }),
    text: `Custom piece to make: ${r.number}. ${vendorUrl()}/custom/${r.id}`,
  };
}
function adminCustomRequestSeller(r, { kind, sellerName, note }) {
  const heading = kind === "declined" ? `${sellerName} cannot make ${r.number}` : kind === "quoted" ? `${sellerName} sent a price for ${r.number}` : `${r.number} is ready`;
  return {
    subject: heading,
    html: layout({ preheader: heading, heading, bodyHtml: `${crSummary(r)}${kind === "quoted" ? detailsTable([["Seller price", r.seller_price_cents != null ? money(Number(r.seller_price_cents), "KES") : ""], ["Days needed", r.seller_days]]) : ""}${note ? `<p><strong>${kind === "declined" ? "Reason" : "Note"}:</strong> ${esc(note)}</p>` : ""}<p>${kind === "declined" ? "The request is back in your inbox so you can choose another seller." : kind === "quoted" ? "Set the price for the customer and confirm it to them." : "Collect it from the seller, then arrange delivery with the customer."}</p>`, cta: { label: "Open request", href: `${adminUrl()}/custom/${r.id}` } }),
    text: `${heading}. ${adminUrl()}/custom/${r.id}`,
  };
}

module.exports = { sellerCustomConfirmed, customRequestReceived, adminCustomRequest, customRequestStatus, sellerCustomRequest, adminCustomRequestSeller,
  paymentReceived, sellerPaid, invoiceClaimed, orderExpired, bankLines, reviewPosted, returnRequested, returnStatus, orderStatus, ledgerEntry, orderConfirmation, sellerNewOrder, adminNewOrder, orderCancelled,
  adminProductSubmitted, productReviewed, adminVerificationSubmitted, sellerVerification,
  sellerApplicationReceived, adminNewSeller, sellerStatus, esc, layout, detailsTable, storeUrl, vendorUrl, adminUrl, securityLink, verifyEmail, passwordReset, staffInvite };
