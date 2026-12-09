// Applies every migrations/*.sql file that hasn't run yet, in order. Safe to run any number of times.
//   npm run migrate
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");

async function migrate({ log = console.log } = {}) {
  const { pool } = require("../src/config/db");
  const dir = path.join(__dirname, "..", "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await pool.connect();
  const ran = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query("BEGIN");
      try {
        await client.query(fs.readFileSync(path.join(dir, file), "utf8"));
        await client.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [file]);
        await client.query("COMMIT");
        ran.push(file);
        log(`applied ${file}`);
      } catch (e) {
        await client.query("ROLLBACK");
        e.message = `${file}: ${e.message}`;
        throw e;
      }
    }
    if (!ran.length) log("database is up to date");
  } finally {
    client.release();
  }
  return ran;
}

module.exports = { migrate };

if (require.main === module) {
  migrate()
    .then(() => require("../src/config/db").closeDatabase())
    .catch((e) => {
      const parts = [e.message, e.code, ...(e.errors || []).map((x) => `${x.code || ""} ${x.address || ""}:${x.port || ""}`.trim())].filter(Boolean);
      console.error("Migration failed: " + (parts.join(" | ") || String(e)));
      if (e.code === "ECONNREFUSED" || (e.errors || []).some((x) => x.code === "ECONNREFUSED")) console.error("The database refused the connection. Check DATABASE_URL in your .env.");
      process.exit(1);
    });
}
