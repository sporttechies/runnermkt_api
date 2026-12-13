const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { start } = require("./helpers");
const google = require("../src/shared/google");
const PASS = "correct-horse-1";
let t;
test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "old@x.test", name: "Old Customer", password: PASS, type: "customer" }); // unverified, signed up with a password
  await createAccount({ email: "sam@x.test", name: "Sam", password: PASS, type: "vendor", verified: true });
  await createAccount({ email: "boss@x.test", name: "Boss", password: PASS, type: "owner", verified: true });
});
test.after(() => t.stop());

const fake = (claims) => { google.verify = async () => { if (!claims) throw Object.assign(new Error("x"), { status: 401, expose: true }); return claims; }; };
const go = () => t.api("POST", "/api/auth/google", { credential: "x".repeat(40) });

test("a new Google user gets a customer account, signed in, with no password yet", async () => {
  fake({ sub: "g-1", email: "New.Person@Gmail.test", emailVerified: true, name: "New Person" });
  const r = await go();
  assert.equal(r.status, 201); assert.equal(r.body.created, true);
  assert.equal(r.body.user.email, "new.person@gmail.test"); assert.equal(r.body.user.role, "customer");
  assert.equal(r.body.user.emailVerified, true); assert.equal(r.body.user.passwordSet, false);
  const me = await t.api("GET", "/api/customer/me", null, r.body.token);
  assert.equal(me.status, 200); assert.equal(me.body.user.name, "New Person");
  // Same Google person again: same account, not a new one
  const again = await go();
  assert.equal(again.status, 200); assert.equal(again.body.created, false); assert.equal(again.body.user.id, r.body.user.id);
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM customers`)).rows[0].n, 1);
  // They can still choose a password later, without a current one
  assert.equal((await t.api("POST", "/api/auth/password", { newPassword: "a-new-password-1" }, r.body.token)).status, 200);
});

test("Google links to an existing customer with the same email and verifies it", async () => {
  fake({ sub: "g-2", email: "old@x.test", emailVerified: true, name: "Someone" });
  const r = await go();
  assert.equal(r.status, 200); assert.equal(r.body.created, false); assert.equal(r.body.user.emailVerified, true);
  assert.equal((await t.pool.query(`SELECT google_sub FROM auth_accounts WHERE email='old@x.test'`)).rows[0].google_sub, "g-2");
  assert.equal((await t.api("POST", "/api/auth/login", { email: "old@x.test", password: PASS, audience: "customer" })).status, 200); // password still works
  // A different Google account cannot take over that email
  fake({ sub: "g-other", email: "old@x.test", emailVerified: true, name: "Thief" });
  assert.equal((await go()).status, 409);
});

test("sellers and staff cannot sign in to the store through Google, and unverified or bad tokens are refused", async () => {
  fake({ sub: "g-3", email: "sam@x.test", emailVerified: true, name: "Sam" });
  assert.equal((await go()).status, 409);
  fake({ sub: "g-4", email: "boss@x.test", emailVerified: true, name: "Boss" });
  assert.equal((await go()).status, 409);
  fake({ sub: "g-5", email: "unverified@gmail.test", emailVerified: false, name: "U" });
  assert.equal((await go()).status, 400);
  fake(null);
  assert.equal((await go()).status, 401);
  assert.equal((await t.api("POST", "/api/auth/google", { credential: "short" })).status, 400);
});

test("the real token check: signature, audience, issuer and expiry", async () => {
  const real = require("../src/shared/google");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const orig = global.fetch;
  global.fetch = async () => ({ ok: true, headers: { get: () => "public, max-age=60" }, json: async () => ({ keys: [jwk] }) });
  const mk = (claims, key = privateKey) => {
    const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1" })).toString("base64url"), p = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${h}.${p}.${crypto.createSign("RSA-SHA256").update(`${h}.${p}`).sign(key).toString("base64url")}`;
  };
  const good = { iss: "https://accounts.google.com", aud: "client-1", sub: "s1", email: "A@B.test", email_verified: true, name: "A", exp: Math.floor(Date.now() / 1000) + 600 };
  const opts = { clientId: "client-1" };
  try {
    // `real` is the module object whose .verify may have been replaced by the fakes above; call the original through a fresh require
    delete require.cache[require.resolve("../src/shared/google")];
    const fresh = require("../src/shared/google");
    const ok = await fresh.verify(mk(good), opts);
    assert.equal(ok.email, "a@b.test"); assert.equal(ok.emailVerified, true);
    await assert.rejects(fresh.verify(mk({ ...good, aud: "other" }), opts), /verify/);
    await assert.rejects(fresh.verify(mk({ ...good, iss: "https://evil.test" }), opts), /verify/);
    await assert.rejects(fresh.verify(mk({ ...good, exp: Math.floor(Date.now() / 1000) - 5 }), opts), /verify/);
    await assert.rejects(fresh.verify(mk(good, crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey), opts), /verify/); // wrong signer
    await assert.rejects(fresh.verify("not.a.jwt", opts), /verify/);
    await assert.rejects(fresh.verify(mk(good), { clientId: "" }), /not set up/);
  } finally { global.fetch = orig; }
});
