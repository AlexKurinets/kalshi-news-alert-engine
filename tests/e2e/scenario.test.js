'use strict';
// The whole engine inside n8n, against the running Compose stack: the scripted
// timeline is played step by step and each test checks what reached Pushover and
// what the engine recorded. Tests run in order and build on each other.
//   docker compose up -d --wait && npm run test:e2e

const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../../scripts/scenario');

const pushesNow = async () => s.pushes();
const titled = (msgs, re) => msgs.filter((m) => re.test(m.title));
const count = async (sql, params) => Number((await s.one(sql, params)).n);
let seen = 0; // Pushover messages already checked by earlier tests
let startedAt;

async function newPushes() {
  const all = await pushesNow();
  const fresh = all.slice(seen);
  seen = all.length;
  return fresh;
}

test.before(async () => {
  await s.reset();
  seen = 0;
  startedAt = (await s.one('select now() as t')).t;
});

test('step 1: one alert per story, the CPI release is an edge, copies and off-topic items cost nothing', async () => {
  await s.step(1);
  await s.poll();
  const msgs = await newPushes();
  assert.equal(msgs.length, 4, msgs.map((m) => m.title).join(' | '));
  const [cpi] = titled(msgs, /^Consumer Price Index rose 0\.4%/);
  assert.equal(cpi.priority, 1);
  assert.match(cpi.message, /ECCPI-26NOV-T0\.3<\/b>[^\n]*\n[^\n]*\n<b>EDGE after fees:<\/b> buy YES at 62\u00a2, fee 1\.7\u00a2, 36\.3\u00a2 left, 240 contracts/);
  assert.match(cpi.message, /priced in: 2\.8\u00a2 left after the fee/);
  assert.match(cpi.message, /thin book: 12 contracts within 3\u00a2/);
  assert.equal(titled(msgs, /^Heat advisory/).length, 1, 'two outlets, one alert');
  assert.match(titled(msgs, /^Heat advisory/)[0].message, /^Relevant news: trading advantage not verified/);
  const statuses = await s.query("select s.id, i.status from items i join sources s on s.id = i.source_id where i.status <> 'stale' order by i.id");
  assert.deepEqual(statuses.map((r) => r.status).sort(), ['clustered', 'matched', 'matched', 'matched', 'matched', 'not_affected', 'unmatched', 'unmatched']);
  const calls = await s.query('select stories, ok from ai_calls');
  assert.deepEqual(calls, [{ stories: 5, ok: true }], 'five stories in one model call; copies and unmatched items never sent');
});

test('a poll with nothing new sends no model call, no Kalshi call and no alert', async () => {
  const kalshiBefore = await s.kalshiCalls();
  const since = (await s.one('select now() as t')).t;
  await s.poll();
  assert.equal((await newPushes()).length, 0);
  assert.equal(await count('select count(*) as n from ai_calls'), 1);
  assert.equal((await s.kalshiCalls()).orderbooks, kalshiBefore.orderbooks);
  const outcomes = (await s.query('select distinct outcome from fetches where at >= $1', [since])).map((r) => r.outcome);
  assert.ok(outcomes.includes('not_modified'), outcomes.join());
  assert.ok(outcomes.includes('unchanged_body'), outcomes.join());
  assert.ok(!outcomes.includes('ok'), outcomes.join());
});

test('step 2: the correction reverses T0.3, the typo fix is ignored, the climate report finds two edges, broken feeds alert once', async () => {
  await s.step(2);
  await s.poll({ times: 3 });
  await s.checkHealth();
  await s.checkHealth();
  const msgs = await newPushes();
  const [upd] = titled(msgs, /^UPDATE: Correction: Consumer Price Index rose 0\.3%/);
  assert.ok(upd, msgs.map((m) => m.title).join(' | '));
  assert.match(upd.message, /^<b>UPDATE<\/b> to the alert sent at/);
  assert.match(upd.message, /<b>Reverses:<\/b> ECCPI-26NOV-T0\.3 now points to NO/);
  assert.match(upd.message, /buy NO at 42\u00a2, fee 1\.7\u00a2, 56\.3\u00a2 left, 190 contracts/);
  const [climate] = titled(msgs, /^Daily Climate Report: Port Calder/);
  assert.equal(climate.priority, 1);
  assert.match(climate.message, /buy YES at 71\u00a2/);
  assert.match(climate.message, /buy NO at 78\u00a2/);
  assert.equal(titled(msgs, /^Feed down: Northgate Times$/).length, 1);
  assert.equal(titled(msgs, /^Feed down: Harbor Business Daily$/).length, 1);
  assert.match(titled(msgs, /^Feed down: Harbor/)[0].message, /parsed to zero items/);
  assert.equal(titled(msgs, /Heat advisory/).length, 0, 'the typo fix sent nothing');
  const revs = await s.query('select material, reasons from item_revisions order by id');
  assert.deepEqual(revs.map((r) => r.material), [true, false]);
  assert.equal(await count('select count(*) as n from ai_calls'), 2, 'only the correction and the climate report went to the model');
});

test('step 3: a new series is announced, discovery trials one feed and rejects two, the trial goes live, the rate decision alerts', async () => {
  await s.setSetting('trial_hours', '0.005');
  await s.syncPanel();
  await s.listSeries('WXHIGHLO');
  await s.syncMarkets();
  await s.discover();
  await s.step(3);
  await s.poll();
  await s.sleep(20000);
  await s.poll();
  await s.checkHealth();
  const msgs = await newPushes();
  const [digest] = titled(msgs, /^2 new Kalshi markets/);
  assert.match(digest.message, /WXHIGHLO.*\n.*T30\.5[\s\S]*No source covers this series yet/);
  const log = await s.query('select verdict, reasons from discovery_log order by id');
  assert.deepEqual(log.map((r) => r.verdict), ['trial', 'rejected', 'rejected']);
  assert.deepEqual(log.slice(1).map((r) => r.reasons[0]), ['no items from the last 24 hours', 'fetch returned HTTP 404']);
  const [disc] = await s.query("select status, interval_s, settles_series from sources where origin = 'discovery'");
  assert.deepEqual(disc, { status: 'active', interval_s: 300, settles_series: [] });
  assert.equal(titled(msgs, /^New source live: /).length, 1);
  assert.equal(titled(msgs, /^Feed back: /).length, 2);
  const [rate] = titled(msgs, /^Board holds policy rate/);
  assert.match(rate.message, /ECRATE-26DEC-HOLD[\s\S]*buy YES at 88\u00a2/);
  assert.match(rate.message, /ECRATE-26DEC-CUT25[\s\S]*buy NO at 91\u00a2/);
  assert.doesNotMatch(rate.message, /ECCPI/, 'the shortlist offered ECCPI; the model said not affected');
});

test('the canary goes to the listener device silently and is timed end to end', async () => {
  const posted = await s.canary();
  const msgs = await newPushes();
  const [c] = titled(msgs, /^Canary check /);
  assert.deepEqual([c.priority, c.device], [-2, 'canary-listener']);
  assert.ok(c.title.includes(posted.posted_at));
  const rows = await s.latency();
  const canary = rows.find((r) => r.source === 'canary');
  assert.ok(canary && Number(canary.total_p50_s) > 0 && Number(canary.total_p50_s) < 30, JSON.stringify(canary));
});

test('a model outage still delivers the news, marked as a keyword match', async () => {
  await s.http('POST', `${s.URLS.model}/_control/outage`, { on: true });
  try {
    await s.http('POST', `${s.URLS.newsroom}/_control/publish/meridian-wire`, { lag_seconds: 3, item: {
      guid: 'mw-2026-1228-halvern', path: '/weather/halvern-cold-front', title: 'Cold front to reach Halvern late Monday',
      body: 'A cold front is expected to reach Halvern late on December 28, after the afternoon high.' } });
    await s.poll();
  } finally {
    await s.http('POST', `${s.URLS.model}/_control/outage`, { on: false });
  }
  const msgs = await newPushes();
  const [kw] = titled(msgs, /^Cold front to reach Halvern/);
  assert.match(kw.message, /^Keyword match only/);
  const [call] = await s.query('select ok, detail from ai_calls order by id desc limit 1');
  assert.equal(call.ok, false);
});

test('the AI budget: one warning per threshold, then keyword-only alerts until it is raised', async () => {
  await s.setSetting('budget_monthly_usd', '0.001');
  await s.syncPanel();
  await s.checkHealth();
  await s.checkHealth();
  await s.step(4);
  await s.poll();
  const msgs = await newPushes();
  assert.deepEqual(titled(msgs, /^AI (spend|paused)/).map((m) => m.title), ['AI spend at 50% of budget', 'AI spend at 80% of budget', 'AI paused: monthly budget reached']);
  const [kw] = titled(msgs, /^Port Calder could see record warmth/);
  assert.match(kw.message, /^Keyword match only: the AI budget is used up/);
  const calls = await count('select count(*) as n from ai_calls');
  await s.setSetting('budget_monthly_usd', '20');
  await s.syncPanel();
  assert.equal(await count('select count(*) as n from ai_calls'), calls);
});

test('a workflow that stops on an error is logged and reported once', async () => {
  await s.http('PUT', `${s.URLS.sheets}/_control/tab/Sources`, { values: [['ID', 'Name', 'Feed URL', 'Kind', 'Category', 'Check every (s)', 'Settles series', 'Status']] });
  await s.trigger('alerts/panel');
  const deadline = Date.now() + 60000;
  while (await count('select count(*) as n from workflow_errors') === 0) {
    if (Date.now() > deadline) throw new Error('no workflow error recorded');
    await s.sleep(500);
  }
  await s.settle({ quietMs: 3000 });
  const [err] = await s.query('select workflow, node, message from workflow_errors');
  assert.equal(err.node, 'Validate panel');
  assert.match(err.message, /refusing to retire every source/);
  assert.equal(await count("select count(*) as n from sources where status = 'retired' and origin = 'sheet'"), 0);
  const msgs = await newPushes();
  assert.equal(titled(msgs, /^Workflow failed: Control panel/).length, 1);
  await s.http('POST', `${s.URLS.sheets}/_control/reset`);
  await s.syncPanel();
});

test('across the whole run: every alert reached Pushover once and nothing was double-sent', async () => {
  assert.equal(await count('select count(*) as n from pushes where accepted_at is null'), 0);
  // reset() clears the Pushover stand-in after its own setup pushes, so compare from there
  const dup = await s.query('select cluster_id, revision, count(*) as n from pushes where cluster_id is not null group by 1, 2 having count(*) > 1');
  assert.deepEqual(dup, []);
  const all = await pushesNow();
  assert.equal(all.length, await count('select count(*) as n from pushes where requested_at >= $1', [startedAt]));
});
