const test = require("node:test");
const assert = require("node:assert/strict");
const { start, waitFor, tokenFrom } = require("./helpers");

const PASS = "correct-horse-1";
let t, adm, boss;
const ids = {};

async function seller(name, email, status = "approved") {
  const { createAccount } = require("../src/shared/accounts");
  const a = await createAccount({ email, name, password: PASS, type: "vendor", verified: true });
  const s = (await t.pool.query(`INSERT INTO sellers (account_id, slug, name, contact_name, contact_email, status, city, country, description) VALUES ($1,$2,$3,$3,$4,$5,'Nairobi','Kenya','We sell kit') RETURNING id`,
    [a.id, name.toLowerCase().replace(/\W+/g, "-"), name, email, status])).rows[0].id;
  return { accountId: a.id, id: s };
}
async function product(sellerId, name, { cat, status = "published", variants = [[ "M", 5000, 5 ]], tags = [], featured = false, brand = null, images = 2 } = {}) {
  const slug = name.toLowerCase().replace(/\W+/g, "-");
  const p = (await t.pool.query(`INSERT INTO products (seller_id, slug, name, category_id, status, tags, featured, brand, published_at, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), 'A product') RETURNING id`, [sellerId, slug, name, cat ?? null, status, tags, featured, brand])).rows[0].id;
  for (const [i, [label, price, stock, extra]] of variants.entries())
    await t.pool.query(`INSERT INTO product_variants (product_id, label, price_cents, compare_at_cents, stock, track_stock, sort_order, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [p, label, price, extra?.compare ?? null, stock, extra?.track ?? true, i, extra?.active ?? true]);
  for (let i = 0; i < images; i++) await t.pool.query(`INSERT INTO product_images (product_id, url, sort_order) VALUES ($1,$2,$3)`, [p, `https://res.test/${slug}-${i}.jpg`, i]);
  return p;
}

test.before(async () => {
  t = await start();
  const { createAccount } = require("../src/shared/accounts");
  await createAccount({ email: "adm@x.test", name: "Ada Admin", password: PASS, type: "admin", verified: true });
  await createAccount({ email: "boss@x.test", name: "Big Boss", password: PASS, type: "owner", verified: true });
  const login = async (email) => (await t.api("POST", "/api/auth/login", { email, password: PASS, audience: "staff" })).body.token;
  adm = await login("adm@x.test"); boss = await login("boss@x.test");
  ids.run = (await t.pool.query(`INSERT INTO categories (slug, name, sort_order) VALUES ('running','Running',1) RETURNING id`)).rows[0].id;
  ids.cyc = (await t.pool.query(`INSERT INTO categories (slug, name, sort_order) VALUES ('cycling','Cycling',2) RETURNING id`)).rows[0].id;
  await t.pool.query(`INSERT INTO categories (slug, name, active) VALUES ('hidden','Hidden', false)`);
  ids.sam = await seller("Sam Sports", "sam@x.test");
  ids.pend = await seller("Pending Co", "pend@x.test", "pending");
  await product(ids.sam.id, "Trail Jacket", { cat: ids.run, brand: "Peak", tags: ["rain"], featured: true, variants: [["M", 4500, 10, { compare: 6000 }], ["L", 5000, 0]] });
  await product(ids.sam.id, "Road Helmet", { cat: ids.cyc, variants: [["One size", 9000, 2]] });
  await product(ids.sam.id, "Sold Out Socks", { cat: ids.run, variants: [["S", 800, 0]] });
  await product(ids.sam.id, "Untracked Mat", { cat: ids.run, variants: [["Std", 1500, 0, { track: false }]] });
  await product(ids.sam.id, "Draft Shoe", { status: "draft" });
  await product(ids.sam.id, "No Active Option", { variants: [["X", 100, 5, { active: false }]] });
  await product(ids.pend.id, "Hidden Seller Item");
});
test.after(() => t.stop());

test("catalogue shows only live products from approved sellers", async () => {
  const r = await t.api("GET", "/api/public/products?sort=name");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.map((p) => p.name), ["Road Helmet", "Sold Out Socks", "Trail Jacket", "Untracked Mat"]);
  const jacket = r.body.data.find((p) => p.name === "Trail Jacket");
  assert.equal(jacket.priceFromCents, 4500);
  assert.equal(jacket.compareAtCents, 6000);
  assert.equal(jacket.inStock, true);
  assert.equal(jacket.imageUrl, "https://res.test/trail-jacket-0.jpg");
  assert.equal(jacket.hoverImageUrl, "https://res.test/trail-jacket-1.jpg");
  assert.equal(r.body.data.find((p) => p.name === "Sold Out Socks").inStock, false);
  assert.equal(r.body.data.find((p) => p.name === "Untracked Mat").inStock, true);
  assert.equal(r.body.total, 4);
  // suspending the seller or disabling their account hides everything at once
  await t.pool.query(`UPDATE sellers SET status = 'suspended' WHERE id = $1`, [ids.sam.id]);
  assert.equal((await t.api("GET", "/api/public/products")).body.total, 0);
  assert.equal((await t.api("GET", "/api/public/products/trail-jacket")).status, 404);
  await t.pool.query(`UPDATE sellers SET status = 'approved' WHERE id = $1`, [ids.sam.id]);
  await t.pool.query(`UPDATE auth_accounts SET account_status = 'disabled' WHERE id = $1`, [ids.sam.accountId]);
  assert.equal((await t.api("GET", "/api/public/products")).body.total, 0);
  await t.pool.query(`UPDATE auth_accounts SET account_status = 'active' WHERE id = $1`, [ids.sam.accountId]);
  assert.equal((await t.api("GET", "/api/public/products")).body.total, 4);
});

test("filters, search, sorting and paging", async () => {
  const get = async (qs) => (await t.api("GET", `/api/public/products?${qs}`)).body;
  assert.deepEqual((await get("category=cycling")).data.map((p) => p.name), ["Road Helmet"]);
  assert.equal((await get("category=hidden")).total, 0);
  assert.deepEqual((await get("q=rain")).data.map((p) => p.name), ["Trail Jacket"]); // tag
  assert.deepEqual((await get("q=peak")).data.map((p) => p.name), ["Trail Jacket"]); // brand
  assert.equal((await get("q=100%25")).total, 0); // % is not a wildcard
  assert.equal((await get("q=sam sports")).total, 4); // seller name
  assert.deepEqual((await get("featured=1")).data.map((p) => p.name), ["Trail Jacket"]);
  assert.deepEqual((await get("inStock=1&sort=name")).data.map((p) => p.name), ["Road Helmet", "Trail Jacket", "Untracked Mat"]);
  assert.deepEqual((await get("sort=price_asc")).data.map((p) => p.name), ["Sold Out Socks", "Untracked Mat", "Trail Jacket", "Road Helmet"]);
  assert.deepEqual((await get("sort=price_desc&limit=2")).data.map((p) => p.name), ["Road Helmet", "Trail Jacket"]);
  assert.deepEqual((await get("min=10&max=50")).data.map((p) => p.name).sort(), ["Trail Jacket", "Untracked Mat"]);
  const p2 = await get("sort=name&limit=3&page=2");
  assert.equal(p2.pages, 2);
  assert.deepEqual(p2.data.map((p) => p.name), ["Untracked Mat"]);
  assert.equal((await get("seller=sam-sports")).total, 4);
  assert.equal((await get("seller=pending-co")).total, 0);
  const cats = (await t.api("GET", "/api/public/categories")).body.data;
  assert.deepEqual(cats.map((c) => [c.slug, c.productCount]), [["running", 3], ["cycling", 1]]);
});

test("product page: options without exact stock, related products, seller", async () => {
  const r = await t.api("GET", "/api/public/products/trail-jacket");
  assert.equal(r.status, 200);
  const p = r.body.data;
  assert.deepEqual(p.variants.map((v) => [v.label, v.available, v.fewLeft]), [["M", true, null], ["L", false, null]]);
  assert.equal(p.variants[0].compareAtCents, 6000);
  assert.ok(!JSON.stringify(p).includes('"stock"'));
  assert.equal(p.images.length, 2);
  assert.equal(p.seller.slug, "sam-sports");
  assert.deepEqual(p.related.map((x) => x.name).sort(), ["Sold Out Socks", "Untracked Mat"]);
  assert.equal((await t.api("GET", "/api/public/products/draft-shoe")).status, 404);
  assert.equal((await t.api("GET", "/api/public/products/hidden-seller-item")).status, 404);
  assert.equal((await t.api("GET", "/api/public/products/no-active-option")).status, 404);
  // "only a few left" appears when stock is at or under the seller's warning level
  assert.equal((await t.api("GET", "/api/public/products/road-helmet")).body.data.variants[0].fewLeft, 2);
  assert.equal((await t.api("GET", "/api/public/sellers/sam-sports")).body.data.name, "Sam Sports");
  assert.equal((await t.api("GET", "/api/public/sellers/pending-co")).status, 404);
  const home = (await t.api("GET", "/api/public/home")).body;
  assert.deepEqual(home.featured.map((x) => x.name), ["Trail Jacket"]);
  assert.equal(home.newest.length, 4);
});

test("customers: sign up, verify, sign in, profile", async () => {
  assert.equal((await t.api("POST", "/api/customer/register", { name: "C", email: "bad", password: "x" })).status, 400);
  const r = await t.api("POST", "/api/customer/register", { name: "Carol Shopper", email: "Carol@Shop.test", password: "shopper-pass-1", phone: "0711 222333" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.user.role, "customer");
  assert.equal((await t.api("POST", "/api/customer/register", { name: "Carol Two", email: "carol@shop.test", password: "shopper-pass-1" })).status, 409);
  assert.ok(await waitFor(() => tokenFrom(t.outbox, "carol@shop.test")));
  assert.match(t.outbox.find((m) => m.to.includes("carol@shop.test")).text, /http:\/\/store\.test\/verify-email\?token=/);
  assert.equal((await t.api("POST", "/api/auth/email/verify", { token: tokenFrom(t.outbox, "carol@shop.test") })).status, 200);
  const l = await t.api("POST", "/api/auth/login", { email: "carol@shop.test", password: "shopper-pass-1", audience: "customer" });
  assert.equal(l.status, 200);
  ids.carol = l.body.token;
  const me = await t.api("GET", "/api/customer/me", null, ids.carol);
  assert.equal(me.body.phone, "0711 222333");
  assert.equal(me.body.user.emailVerified, true);
  assert.equal((await t.api("GET", "/api/customer/me", null, adm)).status, 403);
  assert.equal((await t.api("GET", "/api/customer/me")).status, 401);
  assert.equal((await t.api("POST", "/api/auth/login", { email: "carol@shop.test", password: "shopper-pass-1", audience: "vendor" })).status, 401);
  const p = await t.api("PATCH", "/api/customer/profile", { name: "Carol S.", phone: "" }, ids.carol);
  assert.equal(p.body.user.name, "Carol S.");
  assert.equal(p.body.phone, null);
  assert.equal((await t.api("PATCH", "/api/customer/profile", {}, ids.carol)).status, 400);
  // customers show up in the admin directory
  assert.equal((await t.api("GET", "/api/admin/accounts?type=customer&q=carol", null, adm)).body.total, 1);
  // sign-ups can be paused
  await t.api("PUT", "/api/admin/settings/registrations", { customers: false, vendors: true }, boss);
  const closed = await t.api("POST", "/api/customer/register", { name: "Late One", email: "late@shop.test", password: "shopper-pass-1" });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.code, "signups_closed");
  await t.api("PUT", "/api/admin/settings/registrations", { customers: true, vendors: true }, boss);
});

test("addresses: first is default, one default only, delete promotes, other customers can't touch them", async () => {
  const A = (o = {}) => ({ recipient: "Carol S.", phone: "0711222333", line1: "12 Kimathi St", city: "Nairobi", ...o });
  assert.equal((await t.api("POST", "/api/customer/addresses", A({ line1: "" }), ids.carol)).status, 400);
  const a1 = await t.api("POST", "/api/customer/addresses", A({ label: "Home" }), ids.carol);
  assert.equal(a1.status, 201, JSON.stringify(a1.body));
  assert.equal(a1.body.data.isDefault, true);
  assert.equal(a1.body.data.country, "Kenya");
  const a2 = await t.api("POST", "/api/customer/addresses", A({ label: "Work", line1: "Westlands Rd" }), ids.carol);
  assert.equal(a2.body.data.isDefault, false);
  const a3 = await t.api("POST", "/api/customer/addresses", A({ label: "Mum", isDefault: true }), ids.carol);
  let list = (await t.api("GET", "/api/customer/addresses", null, ids.carol)).body.data;
  assert.deepEqual(list.map((a) => [a.label, a.isDefault]), [["Mum", true], ["Home", false], ["Work", false]]);
  assert.equal((await t.api("PATCH", `/api/customer/addresses/${a3.body.data.id}`, { isDefault: false }, ids.carol)).status, 400);
  assert.equal((await t.api("PATCH", `/api/customer/addresses/${a2.body.data.id}`, { city: "Mombasa", isDefault: true }, ids.carol)).body.data.city, "Mombasa");
  list = (await t.api("GET", "/api/customer/addresses", null, ids.carol)).body.data;
  assert.equal(list.filter((a) => a.isDefault).length, 1);
  assert.equal(list[0].label, "Work");
  // another customer
  const o = await t.api("POST", "/api/customer/register", { name: "Other Person", email: "other@shop.test", password: "shopper-pass-1" });
  assert.equal((await t.api("PATCH", `/api/customer/addresses/${a1.body.data.id}`, { city: "X" }, o.body.token)).status, 404);
  assert.equal((await t.api("DELETE", `/api/customer/addresses/${a1.body.data.id}`, null, o.body.token)).status, 404);
  assert.equal((await t.api("GET", "/api/customer/addresses", null, o.body.token)).body.data.length, 0);
  // deleting the default hands the role to the oldest remaining
  assert.equal((await t.api("DELETE", `/api/customer/addresses/${a2.body.data.id}`, null, ids.carol)).status, 200);
  list = (await t.api("GET", "/api/customer/addresses", null, ids.carol)).body.data;
  assert.deepEqual(list.map((a) => [a.label, a.isDefault]), [["Home", true], ["Mum", false]]);
  for (let i = 0; i < 8; i++) await t.api("POST", "/api/customer/addresses", A({ label: `x${i}` }), ids.carol);
  assert.equal((await t.api("POST", "/api/customer/addresses", A(), ids.carol)).status, 400); // limit of 10
});

test("cards carry sale, price range and low-stock hints", async () => {
  const sale = (await t.api("GET", "/api/public/products?onSale=1")).body;
  assert.deepEqual(sale.data.map((p) => p.name), ["Trail Jacket"]);
  const jacket = sale.data[0];
  assert.equal(jacket.priceToCents, 5000);
  assert.equal(jacket.lowStock, false);
  const helmet = (await t.api("GET", "/api/public/products?q=helmet")).body.data[0];
  assert.equal(helmet.lowStock, true); // 2 left, threshold 5
  assert.equal(helmet.priceToCents, 9000);
});
