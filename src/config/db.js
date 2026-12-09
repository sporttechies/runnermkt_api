const { Pool } = require("pg");

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Copy .env.example to .env and fill it in.");

// Hosted databases (Neon, Supabase, Render...) need SSL; a local one usually doesn't.
const useSsl = process.env.DATABASE_SSL ? process.env.DATABASE_SSL === "true" : process.env.NODE_ENV === "production";
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 10),
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
});
pool.on("error", (error) => console.error("[db] unexpected idle client error", error));

const query = (text, values) => pool.query(text, values);
async function checkDatabaseConnection() {
  return (await pool.query("SELECT current_database() AS database, NOW() AS server_time")).rows[0];
}
const closeDatabase = () => pool.end();

module.exports = { pool, query, checkDatabaseConnection, closeDatabase };
