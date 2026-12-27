'use strict';
// Prices from Kalshi's orderbook. The book lists bids only: a YES bid at p is the
// same contract as a NO ask at 1 - p. So the best YES ask is $1 less the best NO
// bid, and the contracts offered within a window above that ask are the NO bids
// within the same window below the best NO bid. Prices are kept in ticks of
// $0.0001 because Kalshi quotes sub-penny levels as dollar strings ("0.4250").

const ONE_DOLLAR = 10000;

function toTicks(s) {
  const str = String(s).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`bad price ${s}`);
  const [i, f = ''] = str.split('.');
  return parseInt(i, 10) * ONE_DOLLAR + parseInt((f + '0000').slice(0, 4), 10);
}

// orderbook_fp: { yes_dollars: [[price, count]], no_dollars: [[price, count]] },
// each side ascending, best bid last.
function parseBook(orderbookFp) {
  const side = (levels) => (levels || []).map(([p, q]) => [toTicks(p), Number(q)])
    .filter(([p, q]) => p > 0 && p < ONE_DOLLAR && q > 0)
    .sort((a, b) => a[0] - b[0]);
  return { yes: side(orderbookFp && orderbookFp.yes_dollars), no: side(orderbookFp && orderbookFp.no_dollars) };
}

function sideQuote(book, side, windowTicks) {
  const own = side === 'yes' ? book.yes : book.no;
  const opp = side === 'yes' ? book.no : book.yes;
  const bestOwn = own.length ? own[own.length - 1] : null;
  const bestOpp = opp.length ? opp[opp.length - 1] : null;
  const depth = bestOpp ? opp.filter(([p]) => p >= bestOpp[0] - windowTicks).reduce((s, [, q]) => s + q, 0) : 0;
  return {
    bid: bestOwn ? bestOwn[0] : null,
    ask: bestOpp ? ONE_DOLLAR - bestOpp[0] : null,
    ask_size: bestOpp ? bestOpp[1] : 0,
    depth,
  };
}

function quote(book, depthWindowCents) {
  const w = Math.round(depthWindowCents * 100);
  return { yes: sideQuote(book, 'yes', w), no: sideQuote(book, 'no', w) };
}

// Kalshi's general taker fee: round up(0.07 x C x P x (1 - P)) to the next cent,
// with P in dollars. Returned in ticks for the whole order.
function takerFeeTicks(priceTicks, contracts) {
  const p = priceTicks / ONE_DOLLAR;
  const cents = Math.ceil(0.07 * contracts * p * (1 - p) * 100 - 1e-9);
  return Math.max(0, cents) * 100;
}

const cents = (ticks) => (ticks === null || ticks === undefined ? null : Math.round(ticks) / 100);

module.exports = { ONE_DOLLAR, toTicks, parseBook, quote, takerFeeTicks, cents };
