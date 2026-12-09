// Creates the first owner (super admin), or resets an owner's password.
//   npm run create-owner -- you@company.com "Your Name"
// The password is asked for on screen (hidden). To skip the prompt set OWNER_PASSWORD instead.
require("dotenv").config({ quiet: true });
const bcrypt = require("bcryptjs");
// Asks for a password without showing it. Works in a normal terminal (keystroke by keystroke, so
// Windows PowerShell, macOS and Linux all behave the same) and also when the password is piped in.
function askHidden(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    if (!stdin.isTTY) {
      let data = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (c) => (data += c));
      stdin.on("end", () => { process.stdout.write("\n"); resolve(data.split(/\r?\n/)[0]); });
      return;
    }
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") { stdin.setRawMode(false); process.stdout.write("\n"); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

(async () => {
  const [email, ...rest] = process.argv.slice(2);
  const name = rest.join(" ").trim();
  if (!email || !/^\S+@\S+\.\S+$/.test(email) || name.length < 2) {
    console.error('Usage: npm run create-owner -- email@example.com "Full Name"');
    process.exit(1);
  }
  const password = process.env.OWNER_PASSWORD || (await askHidden("Choose a password (at least 10 characters, nothing will show as you type): "));
  if (!password || password.length < 10) {
    console.error("The password must be at least 10 characters.");
    process.exit(1);
  }
  const { query, closeDatabase } = require("../src/config/db");
  const hash = await bcrypt.hash(password, 12);
  const existing = (await query(`SELECT id, account_type FROM auth_accounts WHERE lower(email) = lower($1)`, [email])).rows[0];
  if (existing && existing.account_type !== "owner") {
    console.error(`That email already belongs to a ${existing.account_type} account. Use a different email.`);
    process.exit(1);
  }
  if (existing) {
    await query(`UPDATE auth_accounts SET password_hash = $2, display_name = $3, account_status = 'active', password_set = true, password_changed_at = now() + interval '1 second', updated_at = now() WHERE id = $1`, [existing.id, hash, name]);
    console.log(`Updated owner ${email}: new password set and old sessions signed out.`);
  } else {
    await query(`INSERT INTO auth_accounts (email, display_name, password_hash, account_type, email_verified_at) VALUES ($1,$2,$3,'owner', now())`, [email.toLowerCase(), name, hash]);
    console.log(`Created owner ${email}. Sign in at your admin console.`);
  }
  await closeDatabase();
})().catch((e) => {
  const parts = [e.message, e.code, ...(e.errors || []).map((x) => `${x.code || ""} ${x.address || ""}:${x.port || ""}`.trim())].filter(Boolean);
  console.error("Could not create the owner: " + (parts.join(" | ") || String(e)));
  if (e.code === "42P01") console.error("The tables don't exist yet. Run: npm run migrate");
  if (e.code === "ECONNREFUSED" || (e.errors || []).some((x) => x.code === "ECONNREFUSED")) console.error("The database refused the connection. Check DATABASE_URL in your .env.");
  process.exit(1);
});
