'use strict';
// Runs the poller's Code nodes in order, outside n8n, against the in-process
// newsroom, Kalshi and model stand-ins. The database steps between them are
// replaced by the smallest stand-in that gives the next node its input, so this
// checks the JavaScript half of the pipeline; tests/db checks the SQL half and
// tests/e2e the two together inside n8n.

const test = require('node:test');
const assert = require('node:assert/strict');

const newsroom = require('../../services/newsroom/server');
const kalshi = require('../../services/kalshi-sim/server');
const { judge } = require('../../services/model-stub/server');
const markets = require('../../src/code-nodes/markets');
const readFeeds = require('../../src/code-nodes/read-feeds');
const selectWork = require('../../src/code-nodes/select-work');
const shortlistStories = require('../../src/code-nodes/shortlist-stories');
const planModelCalls = require('../../src/code-nodes/plan-model-calls');
const assembleMatches = require('../../src/code-nodes/assemble-matches');
const planPricing = require('../../src/code-nodes/plan-pricing');
const priceAndCompose = require('../../src/code-nodes/price-and-compose');
const { settingsFromEnv } = require('../../scripts/migrate');
const sheet = require('../../world/sheet.json');

const SETTINGS = (() => {
  const { refresh, keep } = settingsFromEnv({});
  return { ...refresh, ...keep };
})();

const items = (arr) => arr.map((json) => ({ json }));
let base = {};
let servers = [];

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
    servers.push(s);
  });
}

async function get(url, headers = {}) {
  const r = await fetch(url, { headers });
  return { statusCode: r.status, headers: Object.fromEntries(r.headers), body: await r.text() };
}

async function marketIndex() {
  const wl = sheet.tabs.Watchlist.slice(1).map((r) => ({ series_ticker: r[0], aliases: r[2].split(',').map((x) => x.trim()), active: true }));
  const plan = markets.planSeries(items([{ watchlist: wl }]));
  const responses = [];
  for (const p of plan) {
    const r = await fetch(`${base.kalshi}/trade-api/v2/markets?series_ticker=${p.json.series_ticker}&status=open&limit=1000`);
    responses.push({ json: { statusCode: 200, body: await r.json() } });
  }
  return markets.buildIndex(responses, { all: () => plan.map((p) => p.json) })[0].json.markets;
}

test.before(async () => {
  newsroom.reset();
  kalshi.reset();
  base.newsroom = `http://localhost:${(await listen(newsroom.app)).address().port}`;
  base.kalshi = `http://localhost:${(await listen(kalshi.app)).address().port}`;
});
test.after(() => servers.forEach((s) => s.close()));

test('read feeds: 200 parses, a repeat with the ETag is a 304, a 500 and a redesign count as failures', async () => {
  await fetch(`${base.newsroom}/_control/step/1`, { method: 'POST' });
  const first = await get(`${base.newsroom}/feeds/bes-releases`);
  const etag = first.headers.etag;
  const again = await get(`${base.newsroom}/feeds/bes-releases`, { 'If-None-Match': etag });
  await fetch(`${base.newsroom}/_control/mode/northgate-times`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mode":"http500"}' });
  await fetch(`${base.newsroom}/_control/mode/harbor-business`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mode":"markup_changed"}' });
  const failing = await get(`${base.newsroom}/feeds/northgate-times`);
  const redesigned = await get(`${base.newsroom}/feeds/harbor-business`);
  const sources = [
    { id: 'bes-releases', status: 'active', consecutive_failures: 0, interval_s: 30 },
    { id: 'bes-releases', status: 'active', consecutive_failures: 0, interval_s: 30, etag },
    { id: 'northgate-times', status: 'active', consecutive_failures: 2, interval_s: 60 },
    { id: 'harbor-business', status: 'active', consecutive_failures: 0, interval_s: 120 },
  ];
  const ctx = { node: () => ({ settings: SETTINGS }), all: () => sources };
  const [batch] = readFeeds.run(items([first, again, failing, redesigned]), ctx);
  const r = batch.json.results;
  assert.deepEqual(r.map((x) => x.outcome), ['ok', 'not_modified', 'http_error', 'empty']);
  assert.equal(r[0].items.length, 2);
  assert.equal(r[0].etag, etag);
  assert.deepEqual([r[2].health.status, r[2].health.event], ['degraded', 'degraded']);
  assert.equal(r[3].detail, 'parsed to zero items');
  const cpi = r[0].items.find((i) => i.guid_key === 'g:bes-cpi-2026-11');
  assert.match(cpi.simhash, /^-?\d+$/);
  assert.equal(batch.json.settings.max_item_age_minutes, 120);
});

test('the CPI release becomes an edge alert on T0.3 and the correction reverses it', async () => {
  const index = await marketIndex();
  const ctxBase = { settings: SETTINGS, markets: index };
  const cpiRow = (title, body, revision) => ({
    item_id: 7, cluster_id: 3, is_lead: true, cluster_revision: revision, title, body, url: 'https://bes.example.com/releases/cpi-november-2026',
    published_at: '2026-12-28T13:30:00Z', first_seen_at: '2026-12-28T13:30:12Z', norm_hash: `n${revision}`,
    source_id: 'bes-releases', source_name: 'Bureau of Economic Statistics releases', source_kind: 'official', settles_series: ['ECCPI', 'ECCLAIMS'],
  });
  const timeline = require('../../world/timeline.json').steps;
  const release = timeline['1'][5].item;
  const correction = timeline['2'][0];

  async function run(ingest, prior) {
    const nodes = { 'Load context': ctxBase };
    const ctx = { node: (n) => nodes[n], all: (n) => [].concat(nodes[n]), now: () => '2026-12-28T13:30:14.000Z' };
    const [work] = selectWork.run(items([{ r: ingest }]));
    const [short] = shortlistStories.run([work], ctx);
    nodes['Shortlist stories'] = short.json;
    nodes['Look up AI cache'] = { hits: {}, spend: 0 };
    const plan = planModelCalls.run(items([nodes['Look up AI cache']]), ctx);
    nodes['Plan model calls'] = plan.map((p) => p.json);
    const responses = plan.map((p) => {
      const content = JSON.parse(p.json.request.messages[0].content);
      return { json: { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ stories: content.stories.map(judge) }) }], usage: { input_tokens: 3000, output_tokens: 600 } } };
    });
    const [assembled] = assembleMatches.run(responses, ctx);
    nodes['Assemble matches'] = assembled.json;
    nodes['Record matches'] = { r: { matched_at: '2026-12-28T13:30:13.500Z', prior } };
    const [tick] = planPricing.run([], ctx);
    const r = await fetch(`${base.kalshi}/trade-api/v2/markets/orderbooks?${tick.json.tickers.map((t) => `tickers=${t}`).join('&')}`);
    return { assembled: assembled.json, pushes: priceAndCompose.run([{ json: await r.json() }], ctx).map((p) => p.json) };
  }

  const first = await run({ new_items: [cpiRow(release.title, release.body, 1)], changed_items: [] }, []);
  assert.equal(first.assembled.ledger[0].cost_usd, 0.0006);
  assert.equal(first.pushes.length, 1);
  const p1 = first.pushes[0];
  const t03 = p1.rows.find((r) => r.ticker === 'ECCPI-26NOV-T0.3');
  assert.deepEqual([t03.label, t03.side, t03.ask_ticks, t03.depth], ['edge', 'yes', 6200, 240]);
  assert.match(p1.rows.find((r) => r.ticker === 'ECCPI-26NOV-T0.2').why, /priced in/);
  assert.match(p1.rows.find((r) => r.ticker === 'ECCPI-26NOV-T0.4').why, /thin book: 12/);
  assert.equal(p1.push.priority, 1);

  const changed = { ...cpiRow(correction.title, correction.body, 1), item_revision: 2, old_title: release.title, old_body: release.body };
  const prior = [{ alert_id: 11, cluster_id: 3, ticker: 'ECCPI-26NOV-T0.3', revision: 1, side: 'yes', verified: true, sent_at: '2026-12-28T13:30:15Z' }];
  const second = await run({ new_items: [], changed_items: [changed] }, prior);
  assert.deepEqual(second.assembled.material[0].reasons.includes('correction'), true);
  const p2 = second.pushes[0];
  assert.equal(p2.revision, 2);
  const r03 = p2.rows.find((r) => r.ticker === 'ECCPI-26NOV-T0.3');
  assert.deepEqual([r03.label, r03.side, r03.ask_ticks, r03.reverses, r03.update_of], ['edge', 'no', 4200, true, 11]);
  assert.ok(p2.push.title.startsWith('UPDATE: Correction'));
  assert.match(p2.push.message, /Reverses:<\/b> ECCPI-26NOV-T0.3 now points to NO/);
});

test('cache hits and a used-up budget keep stories away from the model', async () => {
  const index = await marketIndex();
  const story = { story_id: '9r1', item_id: 9, cluster_id: 5, revision: 1, title: 'Heat advisory issued for Port Calder', body: 'Port Calder heat.', norm_hash: 'nh', source_kind: 'news', settles_series: [] };
  const nodes = { 'Load context': { settings: SETTINGS, markets: index } };
  const ctx = { node: (n) => nodes[n], all: (n) => [].concat(nodes[n]) };
  const [short] = shortlistStories.run(items([{ stories: [story], material: [] }]), ctx);
  nodes['Shortlist stories'] = short.json;
  const key = short.json.stories[0].cache_key;
  assert.deepEqual(planModelCalls.run(items([{ hits: { [key]: [] }, spend: 0 }]), ctx).map((i) => i.json), [{ skip: true, paused: false }]);
  assert.deepEqual(planModelCalls.run(items([{ hits: {}, spend: 25 }]), ctx).map((i) => i.json), [{ skip: true, paused: true }]);
  nodes['Look up AI cache'] = { hits: {}, spend: 25 };
  nodes['Plan model calls'] = [{ skip: true, paused: true }];
  const [assembled] = assembleMatches.run(items([{ skip: true, paused: true }]), ctx);
  assert.equal(assembled.json.stories[0].keyword_only, true);
  assert.deepEqual(assembled.json.statuses, [{ item_id: 9, status: 'keyword_only' }]);
});
