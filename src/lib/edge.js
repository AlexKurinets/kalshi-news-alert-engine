'use strict';
// The edge test. An alert is called an edge only when all four hold:
//   1. the story came from a source the Sheet lists as this series' settlement source,
//   2. the value it reports decides the market under the market's strike (compared
//      here, in code, not by the model), with a verified quote from the rules,
//   3. the ask on the winning side plus the taker fee leaves at least edge_min_cents,
//      the fee priced for an order of edge_min_contracts, and
//   4. at least edge_min_contracts are offered within depth_window_cents of that ask.
// Everything else is relevant news with the trading advantage not verified.

const { ONE_DOLLAR, takerFeeTicks } = require('./pricing');

function outcomeFromValue(market, value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const v = Number(value);
  const floor = market.floor_strike === null || market.floor_strike === undefined ? null : Number(market.floor_strike);
  const cap = market.cap_strike === null || market.cap_strike === undefined ? null : Number(market.cap_strike);
  switch (market.strike_type) {
    case 'greater': return floor === null ? null : v > floor ? 'yes' : 'no';
    case 'greater_or_equal': return floor === null ? null : v >= floor ? 'yes' : 'no';
    case 'less': return cap === null ? null : v < cap ? 'yes' : 'no';
    case 'less_or_equal': return cap === null ? null : v <= cap ? 'yes' : 'no';
    case 'between': return floor === null || cap === null ? null : v >= floor && v <= cap ? 'yes' : 'no';
    case 'custom': {
      const c = market.custom_strike;
      return c && c.value !== undefined && c.value !== null ? (v === Number(c.value) ? 'yes' : 'no') : null;
    }
    default: return null;
  }
}

// quote: { yes: {bid, ask, depth}, no: {...} } from pricing.quote()
function decide({ market, result, source, quote, settings }) {
  const minCents = Number(settings.edge_min_cents);
  const minContracts = Number(settings.edge_min_contracts);
  const settlementSource = (source.settles_series || []).includes(market.series_ticker);
  const outcome = settlementSource && result.clause_ok ? outcomeFromValue(market, result.reported_value) : null;
  const side = outcome || (result.direction === 'no' ? 'no' : 'yes');
  const q = quote ? quote[side] : null;
  const base = { side, outcome, settlement_source: settlementSource, verified: false };

  if (!q || q.ask === null) return { ...base, why: 'no offers on that side of the book' };
  const feeTicks = takerFeeTicks(q.ask, minContracts);
  const feePerContract = feeTicks / minContracts;
  const leftTicks = ONE_DOLLAR - q.ask - feePerContract;
  const priced = { ...base, ask: q.ask, fee_per_contract: feePerContract, left: leftTicks, depth: q.depth };

  if (!settlementSource) return { ...priced, why: 'not this market\'s settlement source' };
  if (!outcome) return { ...priced, why: 'does not report the settling value' };
  if (leftTicks < minCents * 100) return { ...priced, why: `priced in: ${(leftTicks / 100).toFixed(1)}\u00a2 left after the fee` };
  if (q.depth < minContracts) return { ...priced, why: `thin book: ${q.depth} contracts within ${settings.depth_window_cents}\u00a2` };
  return { ...priced, verified: true, why: null };
}

module.exports = { outcomeFromValue, decide };
