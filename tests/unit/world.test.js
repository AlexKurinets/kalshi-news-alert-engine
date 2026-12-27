'use strict';
// The synthetic world has to be consistent with itself, or the end-to-end test
// would be testing the data instead of the engine.

const test = require('node:test');
const assert = require('node:assert/strict');
const kalshi = require('../../services/kalshi-sim/server');
const { clauseInRules } = require('../../src/lib/check');

const sources = require('../../world/sources.json').feeds;
const sheet = require('../../world/sheet.json');
const timeline = require('../../world/timeline.json').steps;
const judgments = require('../../world/judgments.json').rules;
const discovery = require('../../world/discovery.json');
const marketsWorld = require('../../world/markets.json').series;

let server;
let base;
const allMarkets = new Map();

test.before(async () => {
  kalshi.reset();
  await new Promise((resolve) => { server = kalshi.app.listen(0, resolve); });
  base = `http://localhost:${server.address().port}/trade-api/v2`;
  for (const s of marketsWorld) {
    await fetch(`http://localhost:${server.address().port}/_control/list-series/${s.series_ticker}`, { method: 'POST' });
    const r = await (await fetch(`${base}/markets?series_ticker=${s.series_ticker}&limit=1000`)).json();
    for (const m of r.markets) allMarkets.set(m.ticker, m);
  }
});
test.after(() => server.close());

test('every quoted clause in the judgments is word for word in that market\'s rules', () => {
  let n = 0;
  for (const rule of judgments) {
    for (const [ticker, j] of Object.entries(rule.markets)) {
      const m = allMarkets.get(ticker);
      assert.ok(m, `no market ${ticker}`);
      assert.ok(clauseInRules(j.clause, m), `${ticker}: "${j.clause}"`);
      n++;
    }
  }
  assert.ok(n >= 20);
});

test('every Sheet source is a newsroom feed, and every timeline step names a real feed', () => {
  const ids = new Set(sources.map((f) => f.id));
  for (const row of sheet.tabs.Sources.slice(1)) {
    assert.ok(ids.has(row[0]), row[0]);
    assert.equal(row[2], `http://newsroom:8370/feeds/${row[0]}`);
  }
  for (const ops of Object.values(timeline)) for (const op of ops) assert.ok(ids.has(op.feed), op.feed);
});

test('every settlement series named in the Sheet is a watched series with markets', () => {
  const watched = new Set(sheet.tabs.Watchlist.slice(1).map((r) => r[0]));
  const series = new Set(marketsWorld.map((s) => s.series_ticker));
  for (const row of sheet.tabs.Sources.slice(1)) {
    for (const s of row[6].split(',').map((x) => x.trim()).filter(Boolean)) {
      assert.ok(watched.has(s) && series.has(s), s);
    }
  }
});

test('the discovery candidates are one good feed, one stale feed and one missing URL', () => {
  const urls = discovery.WXHIGHLO.map((c) => c.url.split('/').pop());
  assert.deepEqual(urls, ['wx-climate-lakeorrin', 'lakeorrin-visitors', 'lake-orrin-news']);
  const listed = new Set(sources.filter((f) => f.listed === false).map((f) => f.id));
  assert.ok(listed.has('wx-climate-lakeorrin') && listed.has('lakeorrin-visitors'));
  assert.ok(!sources.find((f) => f.id === 'lake-orrin-news'));
});

test('synthetic data only: example.com addresses and no real-looking phone numbers', () => {
  const text = JSON.stringify([sources, sheet, timeline, judgments, discovery, marketsWorld]);
  for (const host of text.match(/https?:\/\/[a-z0-9.-]+/g) || []) {
    assert.ok(host.endsWith('.example.com') || host === 'http://newsroom' || host === 'https://jsonfeed.org' || host === 'https://kalshi.com', host);
  }
  assert.doesNotMatch(text, /\(?\d{3}\)?[ -]\d{3}-\d{4}/);
});
