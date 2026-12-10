const { wrap, int } = require("../admin/util");
const { sellerSummary, sellerEntries } = require("../orders/ledger");

const earnings = wrap(async (req, res) => {
  const limit = int(req.query.limit, 25, 1, 100), page = int(req.query.page, 1, 1, 1000);
  const [summary, entries] = await Promise.all([sellerSummary(req.seller.id), sellerEntries(req.seller.id, { limit, offset: (page - 1) * limit })]);
  res.json({ summary, entries: entries.data, total: entries.total, page, pages: Math.max(1, Math.ceil(entries.total / limit)), commissionPercent: req.seller.commission_bps / 100 });
});

module.exports = { earnings };
