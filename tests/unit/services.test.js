'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const newsroom = require('../../services/newsroom/server');
const kalshi = require('../../services/kalshi-sim/server');
const model = require('../../services/model-stub/server');
const pushover = require('../../services/pushover-stub/server');
const sheets = require('../../services/sheets-stub/server');

const servers = [];
const url = {};
const listen = (app) => new Promise((resolve) => {
  const s = app.listen(0, () => resolve(`http://localhost:${s.address().port}`));
  servers.push(s);
});

test.before(async () => {
  newsroom.reset();
  kalshi.reset();
  sheets.reset();
  url.newsroom = await listen(newsroom.app);
  url.kalshi = await listen(kalshi.app);
  url.model = await listen(model.app);
  url.pushover = await listen(pushover.app);
  url.sheets = await listen(sheets.app);
});
test.after(() => servers.forEach((s) => s.close()));

const post = (u, body, headers = {}) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('newsroom: conditional feeds answer 304; a feed that ignores validators always answers 200', async () => {
  const a = await fetch(`${url.newsroom}/feeds/meridian-wire`);
  assert.equal(a.status, 200);
  const b = await fetch(`${url.newsroom}/feeds/meridian-wire`, { headers: { 'If-None-Match': a.headers.get('etag') } });
  assert.equal(b.status, 304);
  const c = await fetch(`${url.newsroom}/feeds/meridian-wire`, { headers: { 'If-Modified-Since': a.headers.get('last-modified') } });
  assert.equal(c.status, 304);
  const d = await fetch(`${url.newsroom}/feeds/civic-dispatch`, { headers: { 'If-None-Match': '"anything"' } });
  assert.equal(d.status, 200);
  assert.equal(d.headers.get('etag'), null);
  assert.equal((await fetch(`${url.newsroom}/feeds/lake-orrin-news`)).status, 404);
});

test('newsroom: a step publishes and the next request misses the old ETag', async () => {
  const a = await fetch(`${url.newsroom}/feeds/bes-releases`);
  await post(`${url.newsroom}/_control/step/1`, {});
  const b = await fetch(`${url.newsroom}/feeds/bes-releases`, { headers: { 'If-None-Match': a.headers.get('etag') } });
  assert.equal(b.status, 200);
  assert.match(await b.text(), /Consumer Price Index rose 0\.4%/);
  const canary = await (await post(`${url.newsroom}/_control/canary`, {})).json();
  assert.match(await (await fetch(`${url.newsroom}/feeds/canary`)).text(), new RegExp(canary.guid));
});

test('kalshi stand-in: bids-only orderbooks in Kalshi\'s shape, batched by repeated tickers', async () => {
  const one = await (await fetch(`${url.kalshi}/trade-api/v2/markets/ECCPI-26NOV-T0.3/orderbook`)).json();
  assert.deepEqual(one.orderbook_fp.no_dollars.at(-1), ['0.3800', '140.00']);
  const many = await (await fetch(`${url.kalshi}/trade-api/v2/markets/orderbooks?tickers=ECCPI-26NOV-T0.3&tickers=NOPE`)).json();
  assert.equal(many.orderbooks.length, 2);
  assert.deepEqual(many.orderbooks[1].orderbook_fp, { yes_dollars: [], no_dollars: [] });
  const list = await (await fetch(`${url.kalshi}/trade-api/v2/markets?series_ticker=WXHIGHPC&status=open&limit=3`)).json();
  assert.equal(list.markets.length, 3);
  assert.equal(list.cursor, '3');
  assert.equal(list.markets[0].yes_ask_dollars, '0.9800');
  const hidden = await (await fetch(`${url.kalshi}/trade-api/v2/markets?series_ticker=WXHIGHLO&status=open`)).json();
  assert.equal(hidden.markets.length, 0);
  await post(`${url.kalshi}/_control/list-series/WXHIGHLO`, {});
  assert.equal((await (await fetch(`${url.kalshi}/trade-api/v2/markets?series_ticker=WXHIGHLO&status=open`)).json()).markets.length, 2);
});

test('model stand-in: needs a key and a JSON schema, answers in the Messages shape with usage', async () => {
  assert.equal((await post(`${url.model}/v1/messages`, {})).status, 401);
  const req = { model: 'claude-haiku-5-5', max_tokens: 100, system: 's', output_config: { format: { type: 'json_schema', schema: {} } },
    messages: [{ role: 'user', content: JSON.stringify({ stories: [{ story_id: 'x', url: 'https://a/press/decision-december-2026', title: 'Hold', text: '',
      candidate_markets: [{ ticker: 'ECRATE-26DEC-HOLD' }, { ticker: 'ECCPI-26NOV-T0.2' }] }] }) }] };
  const res = await (await post(`${url.model}/v1/messages`, req, { 'x-api-key': 'k' })).json();
  assert.equal(res.stop_reason, 'end_turn');
  assert.ok(res.usage.input_tokens > 0);
  const out = JSON.parse(res.content[0].text).stories[0].markets;
  assert.deepEqual(out.map((m) => m.affected), [true, false]);
  await post(`${url.model}/_control/outage`, { on: true });
  assert.equal((await post(`${url.model}/v1/messages`, req, { 'x-api-key': 'k' })).status, 529);
  await post(`${url.model}/_control/outage`, { on: false });
});

test('pushover stand-in: validates like the real API and returns the limit headers', async () => {
  const bad = await post(`${url.pushover}/1/messages.json`, { token: 'x', user: 'local-user-key', message: 'm' });
  assert.equal(bad.status, 400);
  const tooLong = await post(`${url.pushover}/1/messages.json`, { token: 'local-app-token', user: 'local-user-key', message: 'x'.repeat(1025) });
  assert.match((await tooLong.json()).errors[0], /too long/);
  const ok = await post(`${url.pushover}/1/messages.json`, { token: 'local-app-token', user: 'local-user-key', message: 'm', title: 't', priority: 1 });
  assert.equal((await ok.json()).status, 1);
  assert.equal(ok.headers.get('x-limit-app-limit'), '10000');
});

test('sheets stand-in: batchGet needs the bearer token; batchUpdate replaces a tab', async () => {
  const id = 'local-control-panel';
  assert.equal((await fetch(`${url.sheets}/v4/spreadsheets/${id}/values:batchGet?ranges=Sources!A1:H500`)).status, 401);
  const auth = { authorization: 'Bearer local-stub-token' };
  const got = await (await fetch(`${url.sheets}/v4/spreadsheets/${id}/values:batchGet?ranges=Sources!A1:H500&ranges=Settings!A1:B100`, { headers: auth })).json();
  assert.equal(got.valueRanges[0].values[0][0], 'ID');
  assert.equal(got.valueRanges[0].values.length, 13);
  await post(`${url.sheets}/v4/spreadsheets/${id}/values:batchUpdate`, { data: [{ range: 'Health!A1', values: [['Source'], ['a'], ['', '']] }] }, auth);
  assert.deepEqual(await (await fetch(`${url.sheets}/_control/tab/Health`)).json(), [['Source'], ['a']]);
});
