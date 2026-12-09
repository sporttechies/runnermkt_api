const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, tokenFrom } = require("./helpers");

let t, adm, boss, ids = {};
const PASS = "correct-horse-1";

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  for (const [k, email, name, type] of [["cust", "cust@x.test", "Carol Customer", "customer"], ["sell", "sell@x.test", "Sam Seller", "vendor"], ["adm", "adm@x.test", "Ada Admin", "admin"], ["boss", "boss@x.test", "Big Boss", "owner"]]) {
    ids[k] = (await createAccount({ email, name, password: PASS, type, verified: type !== "customer" })).id;
  }
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  adm = await login("adm@x.test", "staff");
  boss = await login("boss@x.test", "staff");
});
test.after(() => t.stop());

test("admin routes need staff; owner-only routes reject admins", async () => {
  assert.equal((await t.api("GET", "/api/admin/overview")).status, 401);
  const cust = (await t.api("POST", "/api/auth/login", { email: "cust@x.test", password: PASS, audience: "customer" })).body.token;
  assert.equal((await t.api("GET", "/api/admin/overview", null, cust)).status, 403);
  assert.equal((await t.api("GET", "/api/admin/overview", null, adm)).status, 200);
  for (const p of ["/api/admin/staff", "/api/admin/audit", "/api/admin/settings"]) assert.equal((await t.api("GET", p, null, adm)).status, 403, p);
  assert.equal((await t.api("GET", "/api/admin/staff", null, boss)).status, 200);
});

test("overview", async () => {
  const o = (await t.api("GET", "/api/admin/overview", null, boss)).body.data;
  assert.equal(o.accounts.customer.total, 1);
  assert.equal(o.accounts.vendor.total, 1);
  assert.equal(o.signups.length, 14);
  assert.equal(o.system.database, "ok");
  assert.ok(Array.isArray(o.recentActivity));
  const a = (await t.api("GET", "/api/admin/overview", null, adm)).body.data;
  assert.equal(a.security, null);
  assert.deepEqual(a.recentActivity, []);
});

test("accounts directory, disable ends session, reset link", async () => {
  const l = (await t.api("GET", "/api/admin/accounts?type=vendor", null, adm)).body;
  assert.equal(l.total, 1);
  assert.equal(l.data[0].typeLabel, "Seller");
  assert.equal((await t.api("GET", "/api/admin/accounts?unverified=1", null, adm)).body.total, 1);
  assert.equal((await t.api("GET", "/api/admin/accounts?q=carol", null, adm)).body.total, 1);
  // staff are not in this directory
  assert.equal((await t.api("POST", `/api/admin/accounts/${ids.adm}/status`, { status: "disabled" }, boss)).status, 404);
  const cust = (await t.api("POST", "/api/auth/login", { email: "cust@x.test", password: PASS, audience: "customer" })).body.token;
  assert.equal((await t.api("POST", `/api/admin/accounts/${ids.cust}/status`, { status: "disabled" }, adm)).status, 200);
  assert.equal((await t.api("GET", "/api/auth/me", null, cust)).status, 401);
  assert.equal((await t.api("POST", `/api/admin/accounts/${ids.cust}/send-reset`, null, adm)).status, 409);
  await t.api("POST", `/api/admin/accounts/${ids.cust}/status`, { status: "active" }, adm);
  assert.equal((await t.api("POST", `/api/admin/accounts/${ids.cust}/send-reset`, null, adm)).status, 200);
  assert.ok(await waitFor(() => tokenFrom(t.outbox, "cust@x.test")));
});

test("staff: invite, owner needs password, rules", async () => {
  assert.equal((await t.api("POST", "/api/admin/staff", { name: "New Owner", email: "no@x.test", role: "owner" }, boss)).status, 403);
  assert.equal((await t.api("POST", "/api/admin/staff", { name: "New Owner", email: "no@x.test", role: "owner", confirmPassword: "nope" }, boss)).body.code, "confirm_password");
  const c = await t.api("POST", "/api/admin/staff", { name: "New Admin", email: "na@x.test", role: "admin" }, boss);
  assert.equal(c.status, 201);
  assert.equal(c.body.data.invitePending, true);
  assert.equal((await t.api("POST", "/api/admin/staff", { name: "Dup", email: "na@x.test", role: "admin" }, boss)).status, 409);
  assert.ok(await waitFor(() => tokenFrom(t.outbox, "na@x.test")));
  // invitee sets a password and signs in
  const tok = tokenFrom(t.outbox, "na@x.test");
  const r = await t.api("POST", "/api/auth/password/reset", { token: tok, newPassword: "brand-new-pass-1" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await t.api("POST", "/api/auth/login", { email: "na@x.test", password: "brand-new-pass-1", audience: "staff" })).status, 200);
  const id = c.body.data.id;
  assert.equal((await t.api("POST", `/api/admin/staff/${id}/send-link`, null, boss)).body.kind, "reset");
  // own role / last owner
  assert.equal((await t.api("PATCH", `/api/admin/staff/${ids.boss}`, { role: "admin", confirmPassword: PASS }, boss)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/staff/${ids.boss}/status`, { status: "disabled" }, boss)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/staff/${ids.boss}/sign-out`, null, boss)).status, 400);
  // promote needs password
  assert.equal((await t.api("PATCH", `/api/admin/staff/${id}`, { role: "owner" }, boss)).body.code, "confirm_password");
  assert.equal((await t.api("PATCH", `/api/admin/staff/${id}`, { role: "owner", confirmPassword: PASS }, boss)).body.data.role, "owner");
  // second owner can now demote first? last-owner rule: two owners, so allowed
  await new Promise((r) => setTimeout(r, 1200)); // a role change ends older sessions; sign in after that moment
  const boss2 = (await t.api("POST", "/api/auth/login", { email: "na@x.test", password: "brand-new-pass-1", audience: "staff" })).body.token;
  assert.equal((await t.api("PATCH", `/api/admin/staff/${ids.boss}`, { role: "admin", confirmPassword: "brand-new-pass-1" }, boss2)).status, 200);
  // boss is now admin and was signed out
  assert.equal((await t.api("GET", "/api/admin/staff", null, boss)).status, 401);
  // now boss2 is the only owner
  assert.equal((await t.api("POST", `/api/admin/staff/${id}/status`, { status: "disabled" }, boss2)).status, 400);
  // disable the demoted one
  assert.equal((await t.api("POST", `/api/admin/staff/${ids.boss}/status`, { status: "disabled" }, boss2)).status, 200);
  boss = boss2;
});

test("audit log and CSV", async () => {
  const a = (await t.api("GET", "/api/admin/audit?security=1", null, boss)).body;
  assert.ok(a.total > 0);
  assert.ok(a.data.some((r) => r.action === "staff.created"));
  assert.ok(!JSON.stringify(a).includes("brand-new-pass"));
  assert.equal((await t.api("GET", "/api/admin/audit?q=zzzznothing", null, boss)).body.total, 0);
  const r = await fetch(t.base + "/api/admin/audit/export", { headers: { Authorization: `Bearer ${boss}` } });
  assert.match(r.headers.get("content-type"), /text\/csv/);
  assert.ok((await r.text()).replace(/^\uFEFF/, "").startsWith("\"Time\""));
});

test("settings and public site status", async () => {
  assert.equal((await t.api("PUT", "/api/admin/settings/announcement", { enabled: true, level: "info", message: "" }, boss)).status, 400);
  assert.equal((await t.api("PUT", "/api/admin/settings/nope", {}, boss)).status, 404);
  assert.equal((await t.api("PUT", "/api/admin/settings/announcement", { enabled: true, level: "warning", message: "Delays" }, boss)).status, 200);
  await t.api("PUT", "/api/admin/settings/registrations", { customers: true, vendors: false }, boss);
  const s = await t.api("GET", "/api/public/site-status");
  assert.equal(s.status, 200);
  assert.equal(s.body.announcement.message, "Delays");
  assert.equal(s.body.registrations.vendors, false);
  assert.match(s.headers.get("cache-control"), /max-age=30/);
  assert.ok((await t.api("GET", "/api/admin/audit?q=announcement", null, boss)).body.total >= 1);
});
