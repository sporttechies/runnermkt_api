const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor } = require("./helpers");
const { rateLimit } = require("../src/shared/middleware/rate-limit");
const PASS = "correct-horse-1";
let t, boss, sam, ann, samId, annId;

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "boss@x.test", name: "Boss", password: PASS, type: "owner", verified: true });
  for (const [em, slug] of [["sam@x.test", "sam"], ["ann@x.test", "ann"]]) {
    const a = await createAccount({ email: em, name: slug, password: PASS, type: "vendor", verified: true });
    const id = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, commission_bps) VALUES ($1,$2,$3,$2,$4,'approved',1000) RETURNING id`, [a.id, slug, slug + " Curios", em])).rows[0].id;
    slug === "sam" ? (samId = id) : (annId = id);
  }
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  boss = await login("boss@x.test", "staff"); sam = await login("sam@x.test", "vendor"); ann = await login("ann@x.test", "vendor");
});
test.after(() => t.stop());

const ask = (over = {}) => ({ name: "Marie Dupont", email: "marie@fr.test", phone: "+33612345678", itemType: "bracelet", quantity: 2, language: "French", description: "Je voudrais un bracelet avec le drapeau du Kenya et le nom MARIE écrit en blanc.", ...over });

test("a customer asks in any language, staff translate and assign, the seller makes it, everyone is emailed", async () => {
  rateLimit.resetAll();
  assert.equal((await t.api("POST", "/api/public/custom-requests", ask({ description: "short" }))).status, 400);
  assert.equal((await t.api("POST", "/api/public/custom-requests", ask({ itemType: "car" }))).status, 400);
  assert.equal((await t.api("POST", "/api/public/custom-requests", ask({ imageDataUrl: "data:image/png;base64,AAAA" }))).status, 400); // not a real picture
  assert.equal((await t.api("POST", "/api/public/custom-requests", ask({ website: "http://spam" }))).body.data.number, "CR-RECEIVED"); // bots get a quiet success

  rateLimit.resetAll();
  const made = await t.api("POST", "/api/public/custom-requests", ask());
  assert.equal(made.status, 201); const num = made.body.data.number;
  assert.match(num, /^CR-[A-Z0-9]{6}$/); assert.equal(made.body.data.status, "new"); assert.equal(made.body.data.contact, undefined);
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM custom_requests`)).rows[0].n, 1); // the bot's was not saved
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("marie@fr.test") && m.subject.includes(num))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("boss@x.test") && /New custom request/.test(m.subject))));

  // Following it needs the number and the email
  assert.equal((await t.api("POST", "/api/public/custom-requests/track", { number: num.toLowerCase(), email: "MARIE@fr.test" })).body.data.statusLabel, "Received");
  assert.equal((await t.api("POST", "/api/public/custom-requests/track", { number: num, email: "other@x.test" })).status, 404);

  // Staff only
  assert.equal((await t.api("GET", "/api/admin/custom-requests", null, sam)).status, 403);
  const inbox = (await t.api("GET", "/api/admin/custom-requests", null, boss)).body;
  assert.equal(inbox.counts.new, 1);
  const id = inbox.data[0].id; assert.equal(inbox.data[0].contact.phone, "+33612345678"); assert.equal(inbox.data[0].language, "French");

  // Cannot send to a seller before choosing one
  assert.equal((await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "with_seller" }, boss)).status, 400);
  const p = await t.api("PATCH", `/api/admin/custom-requests/${id}`, { englishBrief: "A bracelet with the Kenya flag and the name MARIE in white.", priceCents: 150000, estimatedDays: 3, sellerId: samId, adminNote: "Called her" }, boss);
  assert.equal(p.status, 200); assert.equal(p.body.data.seller.name, "sam Curios");
  assert.equal((await t.api("PATCH", `/api/admin/custom-requests/${id}`, { sellerId: "11111111-1111-4111-8111-111111111111" }, boss)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "contacted", message: "Hello Marie, the price is KES 1,500 for two." }, boss)).status, 200);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("marie@fr.test") && /KES 1,500/.test(m.html))));
  assert.equal((await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "with_seller" }, boss)).status, 200);

  // The seller gets the English brief and no customer details
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /MARIE in white/.test(m.html))));
  const mail = t.outbox.find((m) => m.to.includes("sam@x.test") && /MARIE in white/.test(m.html));
  assert.ok(!/marie@fr\.test|33612345678|Dupont/.test(mail.html));
  const mine = (await t.api("GET", "/api/vendor/custom-requests", null, sam)).body.data;
  assert.equal(mine.length, 1); assert.equal(mine[0].brief, "A bracelet with the Kenya flag and the name MARIE in white.");
  assert.ok(!JSON.stringify(mine).match(/marie@fr|33612345678|Dupont/));
  assert.deepEqual((await t.api("GET", "/api/vendor/custom-requests", null, ann)).body.data, []);
  assert.equal((await t.api("GET", `/api/vendor/custom-requests/${id}`, null, ann)).status, 404);
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "ready" }, sam)).status, 409); // start first
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "start" }, sam)).status, 409); // not before the price is confirmed

  // The seller replies with a price for the work; the customer hears nothing yet, RunnerMKT does
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "quote", days: 2 }, sam)).status, 400);
  const q = await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "quote", priceCents: 80000, days: 2, note: "Beads in stock" }, sam);
  assert.equal(q.status, 200); assert.equal(q.body.data.status, "quoted"); assert.deepEqual(q.body.data.quote, { priceCents: 80000, days: 2 });
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("boss@x.test") && /sent a price/.test(m.subject) && /800\.00/.test(m.html))));
  assert.ok(!t.outbox.some((m) => m.to.includes("marie@fr.test") && /quote|800\.00/i.test(m.html)));
  const seen = (await t.api("GET", `/api/admin/custom-requests/${id}`, null, boss)).body.data;
  assert.equal(seen.status, "quoted"); assert.deepEqual(seen.sellerQuote, { priceCents: 80000, days: 2, quotedAt: seen.sellerQuote.quotedAt });
  assert.equal((await t.api("GET", `/api/public/custom-requests/track`, null)).status, 404);
  assert.equal((await t.api("POST", "/api/public/custom-requests/track", { number: num, email: "marie@fr.test" })).body.data.sellerQuote, undefined); // never shown to the customer
  // Admin confirms the final price to the customer; only then may the seller start
  const c = await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "confirmed", message: "All agreed, thank you Marie." }, boss);
  assert.equal(c.status, 200);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("marie@fr.test") && /is confirmed/.test(m.subject) && /1,500\.00/.test(m.html))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /Go ahead/.test(m.subject))));

  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "start" }, sam)).body.data.status, "in_progress");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("marie@fr.test") && /started making/.test(m.subject))));
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "ready" }, sam)).body.data.status, "ready");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("marie@fr.test") && /is ready/.test(m.subject))));
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("boss@x.test") && /is ready/.test(m.subject))));
  assert.equal((await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "completed" }, boss)).status, 200);
  assert.equal((await t.api("POST", "/api/public/custom-requests/track", { number: num, email: "marie@fr.test" })).body.data.statusLabel, "Delivered");
});

test("a seller can decline, and the request returns to the inbox", async () => {
  rateLimit.resetAll();
  const id = (await t.api("POST", "/api/public/custom-requests", ask({ email: "jun@jp.test", language: "Japanese", description: "ケニアの国旗のブレスレットを作ってください。名前はJUNです。" }))).body.data && (await t.pool.query(`SELECT id FROM custom_requests WHERE contact_email = 'jun@jp.test'`)).rows[0].id;
  assert.equal((await t.api("PATCH", `/api/admin/custom-requests/${id}`, { sellerId: annId }, boss)).status, 200);
  assert.equal((await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "with_seller" }, boss)).status, 200);
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "decline" }, ann)).status, 400); // needs a reason
  assert.equal((await t.api("POST", `/api/vendor/custom-requests/${id}/action`, { action: "decline", note: "Out of beads this week" }, ann)).status, 200);
  const r = (await t.api("GET", `/api/admin/custom-requests/${id}`, null, boss)).body.data;
  assert.equal(r.status, "contacted"); assert.equal(r.seller, null); assert.match(r.sellerNote, /Out of beads/);
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("boss@x.test") && /cannot make/.test(m.subject))));
  // The customer is not told about the decline; the original text (not yet translated) shows to the next seller
  await t.api("PATCH", `/api/admin/custom-requests/${id}`, { sellerId: samId }, boss);
  await t.api("POST", `/api/admin/custom-requests/${id}/status`, { status: "with_seller" }, boss);
  const b = (await t.api("GET", "/api/vendor/custom-requests", null, sam)).body.data.find((x) => x.id === id);
  assert.equal(b.briefIsTranslated, false); assert.match(b.brief, /ケニア/);
});
