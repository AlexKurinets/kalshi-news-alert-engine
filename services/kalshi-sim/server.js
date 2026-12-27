'use strict';
// A stand-in for the read-only part of Kalshi's REST API v2 that the engine uses:
// GET /markets (series_ticker, status, tickers, limit, cursor), GET /markets/{ticker},
// GET /markets/{ticker}/orderbook and GET /markets/orderbooks. Response shapes
// follow Kalshi's: the book lists bids only, as [price_dollars, count_fp] string
// pairs in ascending price order. There is no order endpoint, by design.

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const WORLD = process.env.WORLD_DIR || path.join(__dirname, '..', '..', 'world');
const PORT = Number(process.env.PORT || 8371);

let markets;
let listed;
const calls = { markets: 0, orderbook: 0, orderbooks: 0 };

function fill(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : vars[k]));
}

function reset() {
  const world = JSON.parse(fs.readFileSync(path.join(WORLD, 'markets.json'), 'utf8'));
  markets = new Map();
  listed = new Set();
  for (const s of world.series) {
    if (s.listed !== false) listed.add(s.series_ticker);
    for (const m of s.markets) {
      const strike = m.strike_label || (m.floor_strike !== undefined ? String(m.floor_strike) : '');
      const vars = { strike, change: m.change, outcome: m.outcome, label: m.label };
      const ticker = `${s.event_ticker}-${m.suffix}`;
      markets.set(ticker, {
        series_ticker: s.series_ticker,
        book: m.book,
        market: {
          ticker,
          event_ticker: s.event_ticker,
          market_type: 'binary',
          title: fill(s.title, vars),
          yes_sub_title: fill(s.yes_sub_title, vars),
          status: 'active',
          close_time: s.close_time,
          rules_primary: fill(s.rules_primary, vars),
          rules_secondary: fill(s.rules_secondary, vars),
          strike_type: s.strike_type,
          floor_strike: m.floor_strike === undefined ? undefined : m.floor_strike,
          cap_strike: m.cap_strike,
          custom_strike: m.custom_strike,
        },
      });
    }
  }
  calls.markets = 0;
  calls.orderbook = 0;
  calls.orderbooks = 0;
}
reset();

function bookOf(entry) {
  const side = (levels) => (levels || []).map(([p, q]) => [p, Number(q).toFixed(2)]);
  return { yes_dollars: side(entry.book.yes), no_dollars: side(entry.book.no) };
}

function quoteFields(entry) {
  const yes = entry.book.yes || [];
  const no = entry.book.no || [];
  const bestYes = yes.length ? Number(yes[yes.length - 1][0]) : 0;
  const bestNo = no.length ? Number(no[no.length - 1][0]) : 0;
  return {
    yes_bid_dollars: bestYes.toFixed(4),
    yes_ask_dollars: (1 - bestNo).toFixed(4),
    no_bid_dollars: bestNo.toFixed(4),
    no_ask_dollars: (1 - bestYes).toFixed(4),
  };
}

const visible = (entry) => listed.has(entry.series_ticker);
const app = express();
app.use(express.json());
const api = express.Router();

api.get('/markets/orderbooks', (req, res) => {
  calls.orderbooks++;
  const tickers = [].concat(req.query.tickers || []);
  if (!tickers.length || tickers.length > 100) return res.status(400).json({ code: 'invalid_parameters', message: 'tickers: 1 to 100' });
  return res.json({ orderbooks: tickers.map((t) => {
    const e = markets.get(t);
    return { ticker: t, orderbook_fp: e && visible(e) ? bookOf(e) : { yes_dollars: [], no_dollars: [] } };
  }) });
});

api.get('/markets', (req, res) => {
  calls.markets++;
  let list = [...markets.values()].filter(visible);
  if (req.query.series_ticker) list = list.filter((e) => e.series_ticker === req.query.series_ticker);
  if (req.query.tickers) {
    const want = new Set(String(req.query.tickers).split(','));
    list = list.filter((e) => want.has(e.market.ticker));
  }
  if (req.query.status === 'open') list = list.filter((e) => e.market.status === 'active');
  const limit = Math.min(Number(req.query.limit || 100), 1000);
  const start = Number(req.query.cursor || 0);
  const page = list.slice(start, start + limit);
  const next = start + limit < list.length ? String(start + limit) : '';
  return res.json({ markets: page.map((e) => ({ ...e.market, ...quoteFields(e) })), cursor: next });
});

api.get('/markets/:ticker', (req, res) => {
  const e = markets.get(req.params.ticker);
  if (!e || !visible(e)) return res.status(404).json({ code: 'not_found', message: 'market not found' });
  return res.json({ market: { ...e.market, ...quoteFields(e) } });
});

api.get('/markets/:ticker/orderbook', (req, res) => {
  calls.orderbook++;
  const e = markets.get(req.params.ticker);
  return res.json({ orderbook_fp: e && visible(e) ? bookOf(e) : { yes_dollars: [], no_dollars: [] } });
});

app.use('/trade-api/v2', api);
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.post('/_control/list-series/:series', (req, res) => {
  listed.add(req.params.series);
  res.json({ listed: [...listed] });
});
app.post('/_control/reset', (req, res) => {
  reset();
  res.json({ ok: true });
});
app.get('/_control/calls', (req, res) => res.json(calls));

if (require.main === module) app.listen(PORT, () => console.log(`kalshi-sim on :${PORT}`));
module.exports = { app, reset };
