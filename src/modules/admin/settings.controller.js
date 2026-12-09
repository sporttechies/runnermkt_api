const settings = require("../../shared/settings");
const audit = require("../../shared/audit");
const { HttpError } = require("../../shared/http-error");
const { wrap } = require("./util");

const list = wrap(async (_req, res) => res.json({ data: await settings.all() }));

const update = wrap(async (req, res) => {
  const key = req.params.key;
  if (!settings.keys().includes(key)) throw new HttpError(404, "Unknown setting");
  const before = await settings.get(key);
  const value = await settings.set(key, req.body, req.user.id);
  await audit.record(req, { action: `settings.${key}`, summary: `Changed ${key} settings`, entityType: "setting", entityId: key, meta: { before, after: value } });
  res.json({ data: value });
});

// Public: what the store and seller app need to know (no sign-in). Only non-sensitive fields.
const publicStatus = wrap(async (_req, res) => {
  const [announcement, registrations] = await Promise.all([settings.get("announcement"), settings.get("registrations")]);
  res.set("Cache-Control", "public, max-age=30");
  res.json({ announcement: announcement.enabled ? { level: announcement.level, message: announcement.message } : null, registrations });
});

module.exports = { list, update, publicStatus };
