'use strict';
// Price and compose: quotes from the orderbook, the edge test, update and
// reversal marks against earlier alerts, and the Pushover message.

const { parseBook, quote } = require('../lib/pricing');
const { decide } = require('../lib/edge');
const { composeAlert } = require('../lib/alert');
const { alertRowsFor } = require('../lib/rows');

const out = (json) => ({ json });

function run(items, ctx) {
  const { settings, markets } = ctx.node('Load context');
  const batch = ctx.node('Assemble matches');
  const recorded = ctx.node('Record matches').r || {};
  const books = new Map(((items[0] && items[0].json && items[0].json.orderbooks) || []).map((b) => [b.ticker, b.orderbook_fp]));
  const marketBy = new Map(markets.map((m) => [m.ticker, m]));
  const prior = recorded.prior || [];
  const pricedAt = ctx.now();
  const pushes = [];
  for (const s of batch.stories) {
    const rows = [];
    for (const { ticker, result } of alertRowsFor(s, settings)) {
      const market = marketBy.get(ticker);
      if (!market) continue;
      const fp = books.get(ticker);
      const q = fp ? quote(parseBook(fp), Number(settings.depth_window_cents)) : null;
      const decision = s.keyword_only
        ? { side: 'yes', verified: false, why: 'keyword match only', settlement_source: false, outcome: null }
        : decide({ market, result, source: { settles_series: s.settles_series }, quote: q, settings });
      const before = prior.find((p) => p.cluster_id === s.cluster_id && p.ticker === ticker && p.revision < s.revision);
      const reverses = Boolean(before && before.side && decision.side !== before.side && (decision.outcome || before.verified));
      rows.push({ market, result, quote: q, decision, reverses, before });
    }
    if (!rows.length) continue;
    const previous = s.is_update
      ? prior.filter((p) => p.cluster_id === s.cluster_id && p.revision < s.revision).sort((a, b) => b.revision - a.revision || b.alert_id - a.alert_id)[0]
      : null;
    const storyForAlert = {
      title: s.title, url: s.url, source_name: s.source_name, published_at: s.published_at,
      first_seen_at: s.first_seen_at, kind: s.source_kind === 'canary' ? 'canary' : 'alert',
      update_of: previous || null,
    };
    const { payload } = composeAlert({ story: storyForAlert, rows, settings, keywordOnly: s.keyword_only });
    pushes.push(out({
      kind: storyForAlert.kind,
      cluster_id: s.cluster_id,
      item_id: s.item_id,
      revision: s.revision,
      published_at: s.published_at,
      first_seen_at: s.first_seen_at,
      matched_at: recorded.matched_at,
      priced_at: pricedAt,
      rows: rows.map((r) => ({
        ticker: r.market.ticker,
        label: s.keyword_only ? 'keyword_only' : r.decision.verified ? 'edge' : 'not_verified',
        verified: Boolean(r.decision.verified),
        side: r.decision.side,
        ask_ticks: r.decision.ask === undefined ? null : r.decision.ask,
        fee_ticks: r.decision.fee_per_contract === undefined ? null : r.decision.fee_per_contract,
        left_ticks: r.decision.left === undefined ? null : r.decision.left,
        depth: r.decision.depth === undefined ? null : r.decision.depth,
        why: r.decision.why || null,
        reverses: r.reverses,
        update_of: previous ? previous.alert_id : null,
      })),
      push: payload,
    }));
  }
  return pushes;
}

module.exports = { run };
