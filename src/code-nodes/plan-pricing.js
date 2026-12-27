'use strict';
// Plan pricing: the markets that will be alerted, so their orderbooks can be read
// in one batched request. Nothing to alert means no Kalshi call at all.

const { alertRowsFor } = require('../lib/rows');

const out = (json) => ({ json });

function run(items, ctx) {
  const { settings } = ctx.node('Load context');
  const batch = ctx.node('Assemble matches');
  const tickers = new Set();
  for (const s of batch.stories) for (const row of alertRowsFor(s, settings)) tickers.add(row.ticker);
  if (!tickers.size) return [];
  return [out({ tickers: [...tickers].sort() })];
}

module.exports = { run };
