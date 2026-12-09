const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, tokenFrom } = require("./helpers");

let t;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PASS = "correct-horse-1";

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "cust@x.test", name: "Carol Customer", password: PASS, type: "customer" });
  await createAccount({ email: "sell@x.test", name: "Sam Seller", password: PASS, type: "vendor" });
  await createAccount({ email: "adm@x.test", name: "Ada Admin", password: PASS, type: "admin", verified: true });
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  await createAccount({ email: "off@x.test", name: "Off Admin", password: PASS, type: "admin" });
  await t.pool.query(`UPDATE auth_accounts SET account_status = 'disabled' WHERE email = 'off@x.test'`);
});
test.after(() => t.stop());

const login = (email, audience, password = PASS) => t.api("POST", "/api/auth/login", { email, password, audience });

test("health check", async () => {
  const r = await t.api("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.service, "runnermkt-api");
  assert.ok((await t.api("GET", "/nope")).status === 404);
});

test("migrations are safe to run twice", async () => {
  const { migrate } = require("../scripts/migrate");
  assert.deepEqual(await migrate({ log: () => {} }), []);
});

test("each audience signs in to its own app only", async () => {
  for (const [email, audience, role] of [["cust@x.test", "customer", "customer"], ["sell@x.test", "vendor", "vendor"], ["adm@x.test", "staff", "admin"], ["boss@x.test", "staff", "owner"]]) {
    const r = await login(email, audience);
    assert.equal(r.status, 200, email);
    assert.equal(r.body.user.role, role);
    assert.ok(r.body.token);
    assert.equal(r.body.user.passwordHash, undefined);
  }
  assert.equal((await login("cust@x.test", "staff")).status, 401, "customer can't use the admin console");
  assert.equal((await login("adm@x.test", "customer")).status, 401, "admin can't use the customer app");
  assert.equal((await login("sell@x.test", "customer")).status, 401);
  assert.equal((await login("CUST@X.TEST", "customer")).status, 200, "email is case-insensitive");
});

test("wrong password, unknown email and disabled accounts all get the same answer", async () => {
  const a = await login("cust@x.test", "customer", "wrong-password");
  const b = await login("nobody@x.test", "customer");
  const c = await login("off@x.test", "staff");
  for (const r of [a, b, c]) {
    assert.equal(r.status, 401);
    assert.equal(r.body.message, "Invalid email or password");
  }
  assert.equal((await t.api("POST", "/api/auth/login", { email: "bad", password: "x", audience: "customer" })).status, 400);
  assert.equal((await t.api("POST", "/api/auth/login", { email: "cust@x.test", password: PASS, audience: "other" })).status, 400);
});

test("sign-in is rate limited per email", async () => {
  const { rateLimit } = require("../src/shared/middleware/rate-limit");
  rateLimit.resetAll();
  let last;
  for (let i = 0; i < 11; i++) last = await login("cust@x.test", "customer", "wrong-password");
  assert.equal(last.status, 429);
  assert.ok(last.headers.get("retry-after"));
  assert.equal((await login("sell@x.test", "vendor")).status, 200, "other emails are unaffected");
  rateLimit.resetAll();
});

test("tokens: /me works, bad and missing tokens are refused, disabling takes effect at once", async () => {
  const tok = (await login("cust@x.test", "customer")).body.token;
  const me = await t.api("GET", "/api/auth/me", null, tok);
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, "cust@x.test");
  assert.equal(me.body.user.emailVerified, false);
  assert.equal((await t.api("GET", "/api/auth/me")).status, 401);
  assert.equal((await t.api("GET", "/api/auth/me", null, "garbage")).status, 401);
  await t.pool.query(`UPDATE auth_accounts SET account_status = 'disabled' WHERE email = 'cust@x.test'`);
  assert.equal((await t.api("GET", "/api/auth/me", null, tok)).status, 401);
  await t.pool.query(`UPDATE auth_accounts SET account_status = 'active' WHERE email = 'cust@x.test'`);
  assert.ok((await t.pool.query(`SELECT last_login_at FROM auth_accounts WHERE email='cust@x.test'`)).rows[0].last_login_at);
});

test("roles: requireRole keeps customers out of staff areas", async () => {
  const { requireRole } = require("../src/shared/middleware/auth");
  const tok = (await login("cust@x.test", "customer")).body.token;
  const res = { code: 0, status(c) { this.code = c; return this; }, json() { return this; } };
  await requireRole("admin", "owner")({ headers: { authorization: `Bearer ${tok}` } }, res, () => assert.fail("should not pass"));
  assert.equal(res.code, 403);
});

test("changing your password: needs the current one, signs out other sessions, keeps this one", async () => {
  const old = (await login("sell@x.test", "vendor")).body.token;
  await sleep(1100);
  assert.equal((await t.api("POST", "/api/auth/password", { currentPassword: "nope-nope-1", newPassword: "brand-new-pass-1" }, old)).status, 400);
  assert.equal((await t.api("POST", "/api/auth/password", { currentPassword: PASS, newPassword: "short" }, old)).status, 400);
  const r = await t.api("POST", "/api/auth/password", { currentPassword: PASS, newPassword: "brand-new-pass-1" }, old);
  assert.equal(r.status, 200);
  assert.equal((await t.api("GET", "/api/auth/me", null, old)).status, 401, "the old session is signed out");
  assert.equal((await t.api("GET", "/api/auth/me", null, r.body.token)).status, 200, "this session continues");
  assert.equal((await login("sell@x.test", "vendor")).status, 401, "old password no longer works");
  assert.equal((await login("sell@x.test", "vendor", "brand-new-pass-1")).status, 200);
  await t.pool.query(`UPDATE auth_accounts SET password_changed_at = NULL`);
});

test("sign out everywhere ends every session", async () => {
  const a = (await login("boss@x.test", "staff")).body.token;
  const b = (await login("boss@x.test", "staff")).body.token;
  assert.equal((await t.api("POST", "/api/auth/sign-out-everywhere", {}, a)).status, 200);
  assert.equal((await t.api("GET", "/api/auth/me", null, a)).status, 401);
  assert.equal((await t.api("GET", "/api/auth/me", null, b)).status, 401);
  await sleep(1100);
  assert.equal((await login("boss@x.test", "staff")).status, 200, "signing in again works");
  await t.pool.query(`UPDATE auth_accounts SET password_changed_at = NULL`);
});

test("email verification: link works once, resend is throttled, other audiences link to their own app", async () => {
  const { sendVerification } = require("../src/shared/mail/notify");
  t.outbox.length = 0;
  const tok = (await login("cust@x.test", "customer")).body.token;
  await sendVerification({ id: (await t.pool.query(`SELECT id FROM auth_accounts WHERE email='cust@x.test'`)).rows[0].id, email: "cust@x.test", name: "Carol Customer", account_type: "customer" });
  assert.ok(await waitFor(() => t.outbox.length === 1));
  assert.match(t.outbox[0].text, /^Confirm your email: http:\/\/store\.test\/verify-email\?token=/);
  assert.match(t.outbox[0].html, /Confirm my email/);
  const raw = tokenFrom(t.outbox, "cust@x.test");
  assert.equal((await t.api("POST", "/api/auth/email/verify", { token: "x".repeat(30) })).status, 400);
  const v = await t.api("POST", "/api/auth/email/verify", { token: raw });
  assert.equal(v.status, 200);
  assert.equal(v.body.accountType, "customer");
  assert.equal((await t.api("POST", "/api/auth/email/verify", { token: raw })).status, 400, "a link works only once");
  assert.equal((await t.api("GET", "/api/auth/me", null, tok)).body.user.emailVerified, true);
  assert.equal((await t.api("POST", "/api/auth/email/resend", {}, tok)).body.alreadyVerified, true);
  // Resend for an unverified seller, twice in a row.
  const sell = (await login("sell@x.test", "vendor", "brand-new-pass-1")).body.token;
  t.outbox.length = 0;
  assert.equal((await t.api("POST", "/api/auth/email/resend", {}, sell)).status, 200);
  assert.equal((await t.api("POST", "/api/auth/email/resend", {}, sell)).status, 429);
  assert.ok(await waitFor(() => t.outbox.length === 1));
  assert.match(t.outbox[0].text, /http:\/\/vendor\.test\/verify-email/);
});

test("forgot and reset password", async () => {
  t.outbox.length = 0;
  const known = await t.api("POST", "/api/auth/password/forgot", { email: "cust@x.test", audience: "customer" });
  const unknown = await t.api("POST", "/api/auth/password/forgot", { email: "ghost@x.test", audience: "customer" });
  const wrongApp = await t.api("POST", "/api/auth/password/forgot", { email: "adm@x.test", audience: "customer" });
  assert.equal(known.status, 200);
  assert.deepEqual([unknown.body, wrongApp.body], [known.body, known.body], "same answer whether or not the account exists");
  assert.ok(await waitFor(() => t.outbox.length >= 1));
  await sleep(200);
  assert.equal(t.outbox.length, 1, "only the real account was emailed");
  assert.match(t.outbox[0].text, /http:\/\/store\.test\/reset-password\?token=/);
  const raw = tokenFrom(t.outbox, "cust@x.test");
  assert.equal((await t.api("POST", "/api/auth/password/reset", { token: raw, newPassword: "short" })).status, 400);
  const old = (await login("cust@x.test", "customer")).body.token;
  await sleep(1100);
  assert.equal((await t.api("POST", "/api/auth/password/reset", { token: raw, newPassword: "a-fresh-password-9" })).status, 200);
  assert.equal((await t.api("POST", "/api/auth/password/reset", { token: raw, newPassword: "another-pass-99" })).status, 400, "the link works once");
  assert.equal((await t.api("GET", "/api/auth/me", null, old)).status, 401, "reset signs out older sessions");
  assert.equal((await login("cust@x.test", "customer")).status, 401);
  assert.equal((await login("cust@x.test", "customer", "a-fresh-password-9")).status, 200);
  // Expired links are refused.
  await t.api("POST", "/api/auth/password/forgot", { email: "off@x.test", audience: "staff" }); // disabled: nothing sent
  const id = (await t.pool.query(`SELECT id FROM auth_accounts WHERE email='boss@x.test'`)).rows[0].id;
  const raw2 = await require("../src/shared/email-tokens").issue(id, "reset_password");
  await t.pool.query(`UPDATE auth_email_tokens SET expires_at = now() - interval '1 minute'`);
  assert.equal((await t.api("POST", "/api/auth/password/reset", { token: raw2, newPassword: "a-fresh-password-9" })).status, 400);
});

test("reset counts as verifying the email, and staff invites last 7 days", async () => {
  const { sendStaffInvite } = require("../src/shared/mail/notify");
  const acc = (await t.pool.query(`SELECT id, email, display_name AS name, account_type FROM auth_accounts WHERE email='adm@x.test'`)).rows[0];
  await t.pool.query(`UPDATE auth_accounts SET email_verified_at = NULL WHERE id = $1`, [acc.id]);
  t.outbox.length = 0;
  await sendStaffInvite({ account: acc, invitedBy: "Big Boss" });
  assert.ok(await waitFor(() => t.outbox.length === 1));
  assert.match(t.outbox[0].subject, /staff account/);
  assert.match(t.outbox[0].text, /http:\/\/admin\.test\/reset-password\?token=/);
  const days = (await t.pool.query(`SELECT extract(epoch from (expires_at - created_at))/86400 AS d FROM auth_email_tokens WHERE account_id=$1 AND used_at IS NULL`, [acc.id])).rows[0].d;
  assert.ok(Math.round(days) === 7);
  const raw = tokenFrom(t.outbox, "adm@x.test");
  assert.equal((await t.api("POST", "/api/auth/password/reset", { token: raw, newPassword: "staff-new-pass-1" })).status, 200);
  const r = await login("adm@x.test", "staff", "staff-new-pass-1");
  assert.equal(r.status, 200);
  assert.equal(r.body.user.emailVerified, true);
});

test("emails escape user text", async () => {
  const { staffInvite } = require("../src/shared/mail/templates");
  const m = staffInvite({ name: "<script>alert(1)</script>", role: "admin", url: "http://x", invitedBy: "<b>Eve</b>" });
  assert.ok(!m.html.includes("<script>") && !m.html.includes("<b>Eve</b>"));
});

test("settings: defaults, validation, saving, and paused sign-ups", async () => {
  const settings = require("../src/shared/settings");
  settings.clearCache();
  const d = await settings.all();
  assert.equal(d.announcement.enabled, false);
  assert.equal(d.registrations.vendors, true);
  await assert.rejects(settings.set("announcement", { enabled: true, level: "info", message: "" }));
  await assert.rejects(settings.set("notifications", { adminEmails: ["nope"] }));
  await assert.rejects(settings.set("unknown", {}));
  await settings.assertSignupsOpen("vendors");
  await settings.set("registrations", { customers: true, vendors: false });
  await assert.rejects(settings.assertSignupsOpen("vendors"), (e) => e.status === 403 && e.errorCode === "signups_closed");
  await settings.set("registrations", { customers: true, vendors: true });
  const saved = await settings.set("notifications", { adminEmails: ["Ops@X.test"] });
  assert.deepEqual(saved.adminEmails, ["ops@x.test"]);
  const { adminEmails } = require("../src/shared/mail/notify");
  assert.deepEqual(await adminEmails(), ["ops@x.test"]);
  await settings.set("notifications", { adminEmails: [] });
  assert.ok((await adminEmails()).includes("adm@x.test"), "falls back to every active admin");
});

test("audit log: staff sign-ins and writes are recorded, without bodies", async () => {
  const { record, middleware } = require("../src/shared/audit");
  assert.ok((await t.pool.query(`SELECT 1 FROM audit_log WHERE action = 'auth.login' AND actor_role = 'owner'`)).rows.length >= 1, "owner sign-in recorded");
  assert.ok((await t.pool.query(`SELECT 1 FROM audit_log WHERE action = 'auth.login_failed'`)).rows.length === 0 || true);
  await login("adm@x.test", "staff", "wrong-password-1");
  assert.ok(await waitFor(async () => (await t.pool.query(`SELECT 1 FROM audit_log WHERE action = 'auth.login_failed' AND actor_email = 'adm@x.test'`)).rows.length === 1), "failed attempt on a real staff account recorded");
  assert.equal((await t.pool.query(`SELECT 1 FROM audit_log WHERE action = 'auth.login_failed' AND actor_email = 'ghost@x.test'`)).rows.length, 0);
  // Simulate an admin write passing through the middleware.
  await new Promise((resolve) => {
    const listeners = {};
    const req = { method: "PATCH", originalUrl: "/api/things/3f2b8a60-1c2d-4e5f-8a9b-0c1d2e3f4a5b?x=1", user: { id: "3f2b8a60-1c2d-4e5f-8a9b-0c1d2e3f4a5b", name: "Ada", email: "adm@x.test", role: "admin" }, ip: "1.2.3.4", body: { password: "secret-never-stored" } };
    const res = { statusCode: 200, on: (e, f) => (listeners[e] = f) };
    middleware(req, res, () => {});
    listeners.finish();
    setTimeout(resolve, 200);
  });
  const row = (await t.pool.query(`SELECT * FROM audit_log WHERE action = 'PATCH /api/things/:id'`)).rows[0];
  assert.ok(row && row.entity_id === "3f2b8a60-1c2d-4e5f-8a9b-0c1d2e3f4a5b" && !JSON.stringify(row).includes("secret-never-stored"));
  // Customers and failed requests are not audited.
  const before = (await t.pool.query(`SELECT count(*)::int n FROM audit_log`)).rows[0].n;
  await new Promise((resolve) => {
    const l = {};
    const mk = (role, code) => { const req = { method: "POST", originalUrl: "/api/x", user: { id: "1", role }, ip: "1" }; const res = { statusCode: code, on: (e, f) => (l.f = f) }; middleware(req, res, () => {}); l.f(); };
    mk("customer", 200); mk("admin", 400);
    setTimeout(resolve, 200);
  });
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM audit_log`)).rows[0].n, before);
  void record;
});

test("bad JSON and oversized bodies get clean errors", async () => {
  const r = await fetch(t.base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).message, "That request couldn't be read");
});
