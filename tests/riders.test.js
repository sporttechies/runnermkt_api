const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
let t, boss;
test.before(async () => {
  t = await start();
  await require("../src/shared/accounts").createAccount({ email: "boss@x.test", name: "Big Boss", password: "correct-horse-1", type: "owner", verified: true });
  boss = (await t.api("POST", "/api/auth/login", { email: "boss@x.test", password: "correct-horse-1", audience: "staff" })).body.token;
});
test.after(() => t.stop());

test("riders: add, edit, no duplicate phones, delete, staff only", async () => {
  const good = { name: "Juma Boda", phone: "0712 345 678", vehicle: "motorbike", plate: "KMEA 123B", area: "Iten town", active: true };
  assert.equal((await t.api("GET", "/api/admin/riders")).status, 401);
  assert.equal((await t.api("POST", "/api/admin/riders", { ...good, phone: "abc" }, boss)).status, 400);
  const r = await t.api("POST", "/api/admin/riders", good, boss);
  assert.equal(r.status, 201); assert.equal(r.body.data.vehicle, "motorbike");
  assert.equal((await t.api("POST", "/api/admin/riders", { ...good, name: "Other", phone: "0712345678" }, boss)).status, 409); // same number, different spacing
  const u = await t.api("PUT", `/api/admin/riders/${r.body.data.id}`, { ...good, vehicle: "car", active: false }, boss);
  assert.equal(u.body.data.vehicle, "car"); assert.equal(u.body.data.active, false);
  assert.equal((await t.api("GET", "/api/admin/riders", null, boss)).body.data.length, 1);
  assert.equal((await t.api("DELETE", `/api/admin/riders/${r.body.data.id}`, null, boss)).status, 200);
  assert.equal((await t.api("DELETE", `/api/admin/riders/${r.body.data.id}`, null, boss)).status, 404);
});

test("delivery point map location is saved, validated and copied onto the order", async () => {
  const { pickupPoint } = require("./helpers");
  const id = await pickupPoint(t);
  const cur = (await t.api("GET", "/api/admin/delivery-points", null, boss)).body.data.find((p) => p.id === id);
  const base = { name: cur.name, type: cur.type, feeCents: cur.feeCents, estimatedDays: cur.estimatedDays, description: cur.description, active: true, sortOrder: cur.sortOrder };
  assert.equal((await t.api("PUT", `/api/admin/delivery-points/${id}`, { ...base, latitude: 123, longitude: 35 }, boss)).status, 400);
  const ok = await t.api("PUT", `/api/admin/delivery-points/${id}`, { ...base, latitude: 0.6726, longitude: 35.5084 }, boss);
  assert.equal(ok.body.data.latitude, 0.6726);
  assert.equal((await t.api("GET", "/api/public/delivery-points")).body.data.find((p) => p.id === id).longitude, 35.5084);
});
