'use strict';
// Market sync: one request per watched series for its open markets, the keyword
// index built from titles and aliases, and a digest when new markets appear.

const { sha256Hex } = require('../lib/sha256');
const { marketTerms } = require('../lib/shortlist');

const out = (json) => ({ json });

function planSeries(items) {
  const rows = (items[0] && items[0].json && items[0].json.watchlist) || [];
  return rows.filter((w) => w.active).map((w) => out({ series_ticker: w.series_ticker, aliases: w.aliases || [] }));
}

// limit=1000 is Kalshi's page maximum and no watched series comes close to it, so
// a non-empty cursor means something unexpected: fail loudly rather than close
// markets that were on a page we didn't read.
function buildIndex(items, ctx) {
  const plan = ctx.all('Plan series');
  if (items.length !== plan.length) throw new Error(`got ${items.length} responses for ${plan.length} series`);
  const markets = [];
  const series = [];
  const problems = [];
  plan.forEach((p, i) => {
    const j = items[i].json || {};
    const body = j.body !== undefined && j.statusCode !== undefined ? j.body : j;
    if (j.statusCode !== undefined && (j.statusCode < 200 || j.statusCode >= 300)) {
      problems.push(`${p.series_ticker}: HTTP ${j.statusCode}`);
      return;
    }
    if (!body || !Array.isArray(body.markets)) {
      problems.push(`${p.series_ticker}: no markets array`);
      return;
    }
    if (body.cursor) throw new Error(`${p.series_ticker}: more than one page of open markets`);
    series.push(p.series_ticker);
    for (const m of body.markets) {
      if (m.status !== 'active') continue;
      markets.push({
        ticker: m.ticker, event_ticker: m.event_ticker, series_ticker: p.series_ticker,
        title: m.title, yes_sub_title: m.yes_sub_title, status: m.status, close_time: m.close_time,
        rules_primary: m.rules_primary || '', rules_secondary: m.rules_secondary || '',
        rules_hash: sha256Hex(`${m.rules_primary || ''}\n${m.rules_secondary || ''}`).slice(0, 16),
        strike_type: m.strike_type || null,
        floor_strike: m.floor_strike === undefined ? null : m.floor_strike,
        cap_strike: m.cap_strike === undefined ? null : m.cap_strike,
        custom_strike: m.custom_strike || null,
        terms: marketTerms(m, p.aliases),
      });
    }
  });
  return [out({ series, markets, problems })];
}

function digest(items) {
  const r = (items[0] && items[0].json && items[0].json.r) || {};
  const fresh = r.new_markets || [];
  if (!fresh.length) return [];
  const bySeries = new Map();
  for (const m of fresh) bySeries.set(m.series_ticker, [...(bySeries.get(m.series_ticker) || []), m]);
  const gaps = new Set((r.gaps || []).map((g) => g.series_ticker));
  const lines = [];
  for (const [series, ms] of bySeries) {
    lines.push(`<b>${series}</b>: ${ms.length} new`);
    for (const m of ms.slice(0, 4)) lines.push(`${m.ticker} ${m.yes_sub_title || ''}`.trim());
    if (gaps.has(series)) lines.push('No source covers this series yet; source discovery will look for one.');
  }
  return [out({
    kind: 'digest',
    title: `${fresh.length} new Kalshi market${fresh.length === 1 ? '' : 's'} in your watchlist`,
    message: lines.join('\n').slice(0, 1024),
    html: 1,
    priority: -1,
  })];
}

module.exports = { planSeries, buildIndex, digest };
