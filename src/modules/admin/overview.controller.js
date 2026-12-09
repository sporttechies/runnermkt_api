const { query, checkDatabaseConnection } = require("../../config/db");
const { wrap } = require("./util");
const { version } = require("../../../package.json");

// The numbers an admin sees on arrival. Later parts add their own "needs attention" counts and pipelines here.
const overview = wrap(async (req, res) => {
  const accounts = (await query(
    `SELECT account_type AS type, count(*)::int AS total, count(*) FILTER (WHERE account_status = 'active')::int AS active,
            count(*) FILTER (WHERE email_verified_at IS NULL)::int AS unverified
       FROM auth_accounts WHERE account_type IN ('customer','vendor') GROUP BY 1`)).rows;
  const signups = (await query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day,
            (SELECT count(*)::int FROM auth_accounts a WHERE a.account_type IN ('customer','vendor') AND a.created_at::date = d) AS count
       FROM generate_series(current_date - 13, current_date, interval '1 day') AS d ORDER BY d`)).rows;
  const isOwner = req.user.role === "owner";
  const recent = isOwner
    ? (await query(`SELECT id, at, actor_name, actor_role, summary, action FROM audit_log ORDER BY at DESC, id DESC LIMIT 8`)).rows
    : [];
  const security = isOwner
    ? (await query(
        `SELECT (SELECT count(*)::int FROM audit_log WHERE action = 'auth.login_failed' AND at > now() - interval '24 hours') AS failed,
                (SELECT count(*)::int FROM audit_log WHERE action LIKE 'staff.%' AND at > now() - interval '7 days') AS changes`)).rows[0]
    : null;
  const pendingSellers = (await query(`SELECT count(*)::int AS n FROM sellers WHERE status = 'pending'`)).rows[0].n;
  const pendingProducts = (await query(`SELECT count(*)::int AS n FROM products WHERE status = 'pending_review'`)).rows[0].n;
  let database = "ok";
  try { await checkDatabaseConnection(); } catch { database = "down"; }
  res.json({
    data: {
      accounts: Object.fromEntries(accounts.map((a) => [a.type, { total: a.total, active: a.active, unverified: a.unverified }])),
      signups: signups.map((s) => ({ day: s.day, count: s.count })),
      needsAttention: { sellerApplications: pendingSellers, productsToReview: pendingProducts },
      recentActivity: recent.map((r) => ({ id: Number(r.id), at: r.at, actorName: r.actor_name, actorRole: r.actor_role, summary: r.summary, action: r.action })),
      security: security ? { failedLogins24h: security.failed, staffChanges7d: security.changes } : null,
      system: { database, mail: !!process.env.RESEND_API_KEY, imageStorage: require("../../shared/cloudinary").configured(), version, uptimeSeconds: Math.round(process.uptime()) },
    },
  });
});

module.exports = { overview };
