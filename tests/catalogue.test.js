const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const crypto = require("crypto");
const { start, waitFor } = require("./helpers");

// A stand-in for Cloudinary that checks the request is correctly signed and keeps a list of what is stored.
const SECRET = "shh-secret";
const stored = new Map();
const bad = [];
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
    const params = {};
    for (const [k, v] of form.entries()) if (!["file", "api_key", "signature"].includes(k)) params[k] = String(v);
    const expected = crypto.createHash("sha1").update(Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&") + SECRET).digest("hex");
    if (form.get("signature") !== expected || form.get("api_key") !== "key123") { bad.push(req.url); res.statusCode = 401; return res.end(JSON.stringify({ error: { message: "bad signature" } })); }
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/image/upload")) {
      assert.match(String(form.get("file")), /^data:image\/png;base64,/);
      const publicId = `${params.folder}/img${stored.size + 1}`;
      stored.set(publicId, true);
      return res.end(JSON.stringify({ secure_url: `https://res.test/${publicId}.png`, public_id: publicId }));
    }
    if (req.url.endsWith("/image/destroy")) { stored.delete(params.public_id); return res.end(JSON.stringify({ result: "ok" })); }
    res.statusCode = 404; res.end("{}");
  });
});

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PASS = "correct-horse-1";
let t, adm, boss, sam, ann, samId;

test.before(async () => {
  await new Promise((r) => fake.listen(0, r));
  process.env.CLOUDINARY_CLOUD_NAME = "demo";
  process.env.CLOUDINARY_API_KEY = "key123";
  process.env.CLOUDINARY_API_SECRET = SECRET;
  process.env.CLOUDINARY_API_BASE = `http://127.0.0.1:${fake.address().port}`;
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "adm@x.test", name: "Ada Admin", password: PASS, type: "admin", verified: true });
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const login = async (email, audience) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience })).body.token;
  adm = await login("adm@x.test", "staff");
  boss = await login("boss@x.test", "staff");
  // two sellers, both approved; Sam has a confirmed email, Ann does not
  for (const [email, name, verified] of [["sam@x.test", "Sam Sports", true], ["ann@x.test", "Ann Apparel", false]]) {
    const r = await t.api("POST", "/api/vendor/register", { businessName: name, contactName: name, email, password: PASS, agreeTerms: true });
    await t.api("POST", `/api/admin/sellers/${r.body.seller.id}/status`, { action: "approve" }, adm);
    if (verified) await t.pool.query(`UPDATE auth_accounts SET email_verified_at = now() WHERE email = $1`, [email]);
    if (email === "sam@x.test") samId = r.body.seller.id;
  }
  sam = await login("sam@x.test", "vendor");
  ann = await login("ann@x.test", "vendor");
});
test.after(async () => { fake.close(); await t.stop(); });

const V = (o = {}) => ({ label: "Black / M", priceCents: 4500, stock: 10, ...o });
let catId, pid, vid, shoesCat;

test("categories: admin manages them, names are unique, picture goes to image storage", async () => {
  assert.equal((await t.api("POST", "/api/admin/categories", { name: "Running" })).status, 401);
  const c = await t.api("POST", "/api/admin/categories", { name: "Running", imageDataUrl: PNG }, adm);
  assert.equal(c.status, 201, JSON.stringify(c.body));
  catId = c.body.data.id;
  assert.match(c.body.data.imageUrl, /^https:\/\/res\.test\/runnermkt\/categories\//);
  assert.equal((await t.api("POST", "/api/admin/categories", { name: "running" }, adm)).status, 409);
  shoesCat = (await t.api("POST", "/api/admin/categories", { name: "Shoes" }, adm)).body.data.id;
  assert.equal((await t.api("PATCH", `/api/admin/categories/${shoesCat}`, { sortOrder: 5, active: false }, adm)).body.data.active, false);
  assert.equal((await t.api("POST", "/api/admin/categories", { name: "x", imageDataUrl: "data:image/png;base64,AAAA" }, adm)).status, 400);
  // sellers only see active categories
  const sc = await t.api("GET", "/api/vendor/categories", null, sam);
  assert.deepEqual(sc.body.data.map((x) => x.name), ["Running"]);
  assert.equal((await t.api("GET", "/api/admin/categories", null, adm)).body.data.length, 2);
  assert.deepEqual(bad, []);
});

test("a seller creates a product with options, and only sees their own", async () => {
  assert.equal((await t.api("POST", "/api/vendor/products", { name: "Trail Shoe", categoryId: shoesCat }, sam)).status, 400); // inactive category
  const p = await t.api("POST", "/api/vendor/products", { name: "Trail Runner Jacket", categoryId: catId, tags: ["jacket", "rain"] }, sam);
  assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.equal(p.body.data.status, "draft");
  assert.equal(p.body.data.slug, "trail-runner-jacket");
  assert.equal(p.body.data.currency, "KES");
  pid = p.body.data.id;
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants`, V({ priceCents: 0 }), sam)).status, 400);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants`, V({ compareAtCents: 100 }), sam)).status, 400);
  const v = await t.api("POST", `/api/vendor/products/${pid}/variants`, V({ sku: "TRJ-BLK-M", compareAtCents: 6000 }), sam);
  assert.equal(v.status, 201, JSON.stringify(v.body));
  vid = v.body.data.variants[0].id;
  assert.equal(v.body.data.priceFromCents, 4500);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants`, V({ label: "Other", sku: "trj-blk-m" }), sam)).status, 409);
  // another seller can't see or touch it
  for (const [m, path, body] of [["GET", `/api/vendor/products/${pid}`], ["PATCH", `/api/vendor/products/${pid}`, { name: "Hacked" }], ["POST", `/api/vendor/products/${pid}/variants`, V()], ["PATCH", `/api/vendor/products/${pid}/variants/${vid}`, { priceCents: 1 }], ["POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }], ["DELETE", `/api/vendor/products/${pid}`]])
    assert.equal((await t.api(m, path, body, ann)).status, 404, `${m} ${path}`);
  assert.equal((await t.api("GET", "/api/vendor/products", null, ann)).body.data.length, 0);
  assert.equal((await t.api("GET", "/api/vendor/products", null, sam)).body.data[0].variantCount, 1);
  // editing
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}/variants/${vid}`, { priceCents: 4900 }, sam)).body.data.variants[0].priceCents, 4900);
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}`, { brand: "Peak" }, sam)).body.data.brand, "Peak");
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}`, {}, sam)).status, 400);
  // the seller can't move it along by themselves
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}`, { status: "published", featured: true, sellerId: "x" }, sam)).status, 400); // none of those are things a seller can set
  assert.equal((await t.api("GET", `/api/vendor/products/${pid}`, null, sam)).body.data.status, "draft");
});

test("photos: validated, uploaded to image storage, cover and removal", async () => {
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/images`, { dataUrl: "data:text/html;base64,PGI+" }, sam)).status, 400);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/images`, { dataUrl: "data:image/png;base64,AAAAAAAAAAAAAAAA" }, sam)).status, 400); // wrong signature
  const a = await t.api("POST", `/api/vendor/products/${pid}/images`, { dataUrl: PNG, alt: "Front" }, sam);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.match(a.body.data.images[0].url, new RegExp(`^https://res\\.test/runnermkt/products/${samId}/`));
  const b = await t.api("POST", `/api/vendor/products/${pid}/images`, { dataUrl: PNG }, sam);
  const second = b.body.data.images[1].id;
  const c = await t.api("POST", `/api/vendor/products/${pid}/images/${second}/cover`, null, sam);
  assert.equal(c.body.data.images[0].id, second);
  assert.equal(stored.size, 3); // the category picture and two photos
  const rm = await t.api("DELETE", `/api/vendor/products/${pid}/images/${second}`, null, sam);
  assert.equal(rm.body.data.images.length, 1);
  assert.equal(stored.size, 2); // the removed photo was deleted from storage too
  assert.equal((await t.api("DELETE", `/api/vendor/products/${pid}/images/${second}`, null, ann)).status, 404);
  assert.deepEqual(bad, []);
});

test("submitting needs email, category, an option and a photo; review locks content", async () => {
  const draft = (await t.api("POST", "/api/vendor/products", { name: "Bare" }, ann)).body.data.id;
  assert.equal((await t.api("POST", `/api/vendor/products/${draft}/transition`, { action: "submit" }, ann)).body.code, "email_unverified");
  assert.equal((await t.api("POST", `/api/vendor/products/${draft}/transition`, { action: "submit" }, sam)).status, 404);
  const bare = (await t.api("POST", "/api/vendor/products", { name: "Empty one" }, sam)).body.data.id;
  const msg = async () => (await t.api("POST", `/api/vendor/products/${bare}/transition`, { action: "submit" }, sam)).body.message;
  assert.match(await msg(), /category/);
  await t.api("PATCH", `/api/vendor/products/${bare}`, { categoryId: catId }, sam);
  assert.match(await msg(), /option/);
  await t.api("POST", `/api/vendor/products/${bare}/variants`, V(), sam);
  assert.match(await msg(), /photo/);
  assert.equal((await t.api("DELETE", `/api/vendor/products/${bare}`, null, sam)).status, 200);
  assert.equal((await t.api("GET", `/api/vendor/products/${bare}`, null, sam)).status, 404);

  const s = await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.data.status, "pending_review");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("adm@x.test") && /Product submitted for review/.test(m.subject))));
  // locked while in review
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}`, { name: "New name" }, sam)).status, 409);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants`, V({ label: "L" }), sam)).status, 409);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/images`, { dataUrl: PNG }, sam)).status, 409);
  assert.equal((await t.api("DELETE", `/api/vendor/products/${pid}`, null, sam)).status, 409);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam)).status, 409);
});

test("admin moderation: queue, send back with a note, publish, feature, take down", async () => {
  const q = await t.api("GET", "/api/admin/products?status=pending_review", null, adm);
  assert.equal(q.body.data.length, 1);
  assert.equal(q.body.data[0].seller.name, "Sam Sports");
  assert.equal(q.body.data[0].priceFromCents, 4900);
  assert.ok(q.body.data[0].imageUrl);
  assert.equal((await t.api("GET", "/api/admin/overview", null, adm)).body.data.needsAttention.productsToReview, 1);
  assert.equal((await t.api("POST", `/api/admin/products/${pid}/review`, { action: "send_back" }, adm)).status, 400);
  assert.equal((await t.api("POST", `/api/admin/products/${pid}/review`, { action: "send_back", note: "Add a size chart" }, adm)).body.data.status, "draft");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /Changes needed/.test(m.subject) && /size chart/.test(m.text))));
  assert.equal((await t.api("GET", `/api/vendor/products/${pid}`, null, sam)).body.data.reviewNote, "Add a size chart");
  assert.equal((await t.api("POST", `/api/admin/products/${pid}/review`, { action: "publish" }, adm)).status, 409); // not in review any more
  await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "withdraw" }, sam)).body.data.status, "draft");
  await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam);
  assert.equal((await t.api("PATCH", `/api/admin/products/${pid}`, { featured: true }, adm)).status, 409);
  const pub = await t.api("POST", `/api/admin/products/${pid}/review`, { action: "publish" }, adm);
  assert.equal(pub.body.data.status, "published");
  assert.ok(await waitFor(() => t.outbox.some((m) => m.to.includes("sam@x.test") && /Your product is live/.test(m.subject))));
  assert.equal((await t.api("PATCH", `/api/admin/products/${pid}`, { featured: true }, adm)).body.data.featured, true);
  // a published product: seller may still change price/stock, and can't remove its last active option
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}/variants/${vid}`, { priceCents: 4700 }, sam)).status, 200);
  assert.equal((await t.api("DELETE", `/api/vendor/products/${pid}/variants/${vid}`, null, sam)).status, 409);
  // hiding clears the featured flag; restoring returns it to draft
  const hid = await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "hide" }, sam);
  assert.equal(hid.body.data.status, "archived");
  assert.equal(hid.body.data.featured, false);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "restore" }, sam)).body.data.status, "draft");
  await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam);
  await t.api("POST", `/api/admin/products/${pid}/review`, { action: "publish" }, adm);
  assert.equal((await t.api("POST", `/api/admin/products/${pid}/review`, { action: "unpublish", note: "Counterfeit" }, adm)).body.data.status, "archived");
  const au = (await t.api("GET", "/api/admin/audit?q=product", null, boss)).body;
  assert.ok(au.data.some((e) => e.action === "product.published") && au.data.some((e) => e.action === "product.sent_back"));
  // a suspended seller's product can't be published
  await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "restore" }, sam);
  await t.api("POST", `/api/vendor/products/${pid}/transition`, { action: "submit" }, sam);
  await t.api("POST", `/api/admin/sellers/${samId}/status`, { action: "suspend", note: "x" }, adm);
  assert.equal((await t.api("POST", `/api/admin/products/${pid}/review`, { action: "publish" }, adm)).status, 409);
  // ...and a suspended seller can't change things
  assert.equal((await t.api("PATCH", `/api/vendor/products/${pid}`, { name: "Nope" }, sam)).status, 403);
  assert.equal((await t.api("GET", "/api/vendor/products", null, sam)).status, 200);
  await t.api("POST", `/api/admin/sellers/${samId}/status`, { action: "reinstate" }, adm);
});

test("stock: set, add, never below zero, history kept, low-stock list", async () => {
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants/${vid}/stock`, { mode: "add", quantity: -50 }, sam)).status, 400);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants/${vid}/stock`, { mode: "add", quantity: -7, note: "Damaged" }, sam)).body.data.variants[0].stock, 3);
  const low = await t.api("GET", "/api/vendor/stock?low=1", null, sam);
  assert.equal(low.body.data.length, 1);
  assert.equal(low.body.data[0].lowStock, true);
  assert.equal(low.body.data[0].productName, "Trail Runner Jacket");
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants/${vid}/stock`, { mode: "set", quantity: 40 }, sam)).body.data.variants[0].stock, 40);
  assert.equal((await t.api("GET", "/api/vendor/stock?low=1", null, sam)).body.data.length, 0);
  assert.equal((await t.api("POST", `/api/vendor/products/${pid}/variants/${vid}/stock`, { mode: "set", quantity: 1 }, ann)).status, 404);
  const moves = (await t.pool.query(`SELECT reason, delta, stock_after FROM stock_movements WHERE variant_id = $1 ORDER BY id`, [vid])).rows;
  assert.deepEqual(moves.map((m) => [m.reason, m.delta, m.stock_after]), [["initial", 10, 10], ["adjustment", -7, 3], ["stock_take", 37, 40]]);
  const sum = (await t.api("GET", "/api/vendor/summary", null, sam)).body.data;
  assert.equal(sum.imageStorage, true);
  assert.equal(typeof sum.lowStock, "number");
});

test("category delete is blocked while it has products; seller logo uploads and is replaced", async () => {
  assert.equal((await t.api("DELETE", `/api/admin/categories/${catId}`, null, adm)).status, 409);
  assert.equal((await t.api("DELETE", `/api/admin/categories/${shoesCat}`, null, adm)).status, 200);
  const before = stored.size;
  const l1 = await t.api("PATCH", "/api/vendor/profile", { logoDataUrl: PNG }, sam);
  assert.equal(l1.status, 200, JSON.stringify(l1.body));
  assert.match(l1.body.seller.logoUrl, new RegExp(`/sellers/${samId}/`));
  await t.api("PATCH", "/api/vendor/profile", { logoDataUrl: PNG }, sam);
  assert.equal(stored.size, before + 1); // the first logo was removed when replaced
  assert.equal((await t.api("PATCH", "/api/vendor/profile", { logoDataUrl: "data:image/gif;base64,R0lGODlh" }, sam)).status, 400);
  assert.equal((await t.api("PATCH", "/api/vendor/profile", { removeLogo: true }, sam)).body.seller.logoUrl, null);
});

test("without Cloudinary settings, photo uploads say so clearly", async () => {
  const keep = process.env.CLOUDINARY_CLOUD_NAME;
  delete process.env.CLOUDINARY_CLOUD_NAME;
  const fresh = (await t.api("POST", "/api/vendor/products", { name: "Fresh draft" }, sam)).body.data.id;
  const r = await t.api("POST", `/api/vendor/products/${fresh}/images`, { dataUrl: PNG }, sam);
  process.env.CLOUDINARY_CLOUD_NAME = keep;
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "images_unavailable");
});
