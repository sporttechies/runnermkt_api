const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, tokenFrom } = require("./helpers");

let t, adm, boss;
const PASS = "correct-horse-1";
const APP = { businessName: "Swift Soles", contactName: "Sam Seller", email: "Sam@Swift.test", password: "seller-pass-1", city: "Nairobi", country: "Kenya", agreeTerms: true };

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "adm@x.test", name: "Ada Admin", password: PASS, type: "admin", verified: true });
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const login = async (email) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience: "staff" })).body.token;
  adm = await login("adm@x.test");
  boss = await login("boss@x.test");
});
test.after(() => t.stop());

test("applying: validation, duplicate email, emails sent, pending status", async () => {
  assert.equal((await t.api("POST", "/api/vendor/register", { ...APP, agreeTerms: false })).status, 400);
  assert.equal((await t.api("POST", "/api/vendor/register", { ...APP, password: "short" })).status, 400);
  assert.equal((await t.api("POST", "/api/vendor/register", { ...APP, websiteUrl: "javascript:alert(1)" })).status, 400);
  const r = await t.api("POST", "/api/vendor/register", APP);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.seller.status, "pending");
  assert.equal(r.body.seller.slug, "swift-soles");
  assert.equal(r.body.user.role, "vendor");
  assert.equal((await t.api("POST", "/api/vendor/register", { ...APP, businessName: "Other" })).status, 409);
  // second business with the same name gets its own slug
  const r2 = await t.api("POST", "/api/vendor/register", { ...APP, email: "b@x.test" });
  assert.equal(r2.body.seller.slug, "swift-soles-2");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@swift.test") && /application/i.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("adm@x.test") && /New seller application/.test(m.subject))));
  assert.ok(await waitFor(() => tokenFrom(t.outbox, "sam@swift.test")));
  // the verification link works
  const v = await t.api("POST", "/api/auth/email/verify", { token: tokenFrom(t.outbox, "sam@swift.test") });
  assert.equal(v.status, 200);
});

test("seller signs in to the seller app only and sees their profile", async () => {
  assert.equal((await t.api("POST", "/api/auth/login", { email: "sam@swift.test", password: "seller-pass-1", audience: "staff" })).status, 401);
  const l = await t.api("POST", "/api/auth/login", { email: "sam@swift.test", password: "seller-pass-1", audience: "vendor" });
  assert.equal(l.status, 200);
  const tok = l.body.token;
  const me = await t.api("GET", "/api/vendor/me", null, tok);
  assert.equal(me.body.seller.name, "Swift Soles");
  assert.equal(me.body.user.emailVerified, true);
  assert.equal((await t.api("GET", "/api/vendor/me", null, adm)).status, 403);
  assert.equal((await t.api("GET", "/api/vendor/me")).status, 401);
  const p = await t.api("PATCH", "/api/vendor/profile", { description: "Running shoes", payoutDetails: "M-Pesa 0700 000000", contactName: "Samuel Seller" }, tok);
  assert.equal(p.body.seller.payoutDetails, "M-Pesa 0700 000000");
  assert.equal((await t.api("GET", "/api/vendor/me", null, tok)).body.user.name, "Samuel Seller");
  assert.equal((await t.api("PATCH", "/api/vendor/profile", {}, tok)).status, 400);
  // sellers can't change approval fields
  await t.api("PATCH", "/api/vendor/profile", { status: "approved", commissionPercent: 0 }, tok).catch(() => {});
  assert.equal((await t.api("GET", "/api/vendor/me", null, tok)).body.seller.status, "pending");
});

test("admin review: list, notes, approve/reject/suspend rules, emails, audit", async () => {
  assert.equal((await t.api("GET", "/api/admin/sellers")).status, 401);
  const l = await t.api("GET", "/api/admin/sellers?status=pending", null, adm);
  assert.equal(l.body.counts.pending, 2);
  const [a, b] = l.body.data;
  const id = l.body.data.find((s) => s.slug === "swift-soles").id, other = l.body.data.find((s) => s.slug === "swift-soles-2").id;
  assert.ok(a && b);
  assert.equal((await t.api("GET", "/api/admin/sellers?q=swift", null, adm)).body.data.length, 2);
  assert.equal((await t.api("GET", "/api/admin/sellers/not-an-id", null, adm)).status, 404);

  assert.equal((await t.api("POST", `/api/admin/sellers/${other}/status`, { action: "reject" }, adm)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/sellers/${other}/status`, { action: "reject", note: "Incomplete details" }, adm)).body.data.status, "rejected");
  assert.equal((await t.api("POST", `/api/admin/sellers/${other}/status`, { action: "suspend", note: "x" }, adm)).status, 409);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("b@x.test") && /About your seller application/.test(m.subject) && /Incomplete details/.test(m.text))));
  // the seller sees the reason
  const bt = (await t.api("POST", "/api/auth/login", { email: "b@x.test", password: "seller-pass-1", audience: "vendor" })).body.token;
  assert.equal((await t.api("GET", "/api/vendor/me", null, bt)).body.seller.reviewNote, "Incomplete details");

  assert.equal((await t.api("PATCH", `/api/admin/sellers/${id}`, { commissionPercent: 12.5, adminNotes: "Called them" }, adm)).body.data.commissionPercent, 12.5);
  assert.equal((await t.api("PATCH", `/api/admin/sellers/${id}`, { commissionPercent: 120 }, adm)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/sellers/${id}/status`, { action: "approve" }, adm)).body.data.status, "approved");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@swift.test") && /You're approved/.test(m.subject))));
  assert.equal((await t.api("POST", `/api/admin/sellers/${id}/status`, { action: "approve" }, adm)).status, 409);
  assert.equal((await t.api("POST", `/api/admin/sellers/${id}/status`, { action: "suspend" }, adm)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/sellers/${id}/status`, { action: "suspend", note: "Policy" }, adm)).body.data.status, "suspended");
  assert.equal((await t.api("POST", `/api/admin/sellers/${id}/status`, { action: "reinstate" }, adm)).body.data.status, "approved");
  // overview badge and audit trail
  assert.equal((await t.api("GET", "/api/admin/overview", null, adm)).body.data.needsAttention.sellerApplications, 0);
  const au = (await t.api("GET", "/api/admin/audit?q=seller", null, boss)).body;
  assert.ok(au.data.some((e) => e.action === "seller.approved"));
  assert.ok(au.data.some((e) => e.action === "seller.commission_changed"));
});

test("approvedOnly guard and paused sign-ups", async () => {
  const { approvedOnly } = require("../src/modules/seller/seller.controller");
  let err;
  approvedOnly({ seller: { status: "pending" } }, {}, (e) => (err = e));
  assert.equal(err.status, 403);
  err = undefined;
  approvedOnly({ seller: { status: "approved" } }, {}, (e) => (err = e));
  assert.equal(err, undefined);
  await t.api("PUT", "/api/admin/settings/registrations", { customers: true, vendors: false }, boss);
  const r = await t.api("POST", "/api/vendor/register", { ...APP, email: "late@x.test" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "signups_closed");
});

test("blank optional fields: ignored when applying, cleared when editing", async () => {
  await t.api("PUT", "/api/admin/settings/registrations", { customers: true, vendors: true }, boss);
  const r = await t.api("POST", "/api/vendor/register", { ...APP, email: "nulls@x.test", businessName: "Nulls Ltd", phone: null, description: "", websiteUrl: null, city: null });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tok = r.body.token;
  await t.api("PATCH", "/api/vendor/profile", { payoutDetails: "Bank 123" }, tok);
  const c = await t.api("PATCH", "/api/vendor/profile", { payoutDetails: null, websiteUrl: "" }, tok);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.seller.payoutDetails, null);
});
