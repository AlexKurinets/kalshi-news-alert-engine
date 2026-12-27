'use strict';
// The SQL half of the workflows, against a real Postgres (CI runs a postgres:17
// service; locally, point TEST_DATABASE_URL at a throwaway database). Each test
// starts from an empty schema.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { migrate } = require('../../scripts/migrate');
const { storyHash } = require('../../src/lib/simhash');

const URL = process.env.TEST_DATABASE_URL;
const skip = URL ? false : 'TEST_DATABASE_URL is not set';
let db;

const q = async (sql, params) => (await db.query(sql, params)).rows;
const fn = async (name, payload) => (await q(`select ${name}($1::jsonb) as r`, [JSON.stringify(payload)]))[0].r;

async function fresh() {
  await db.query('drop schema public cascade; create schema public;');
  await migrate(URL, {});
}

function item(guid, title, body, minutesAgo = 1) {
  return { guid_key: `g:${guid}`, url: `https://x.example.com/${guid}`, title, body, published_at: new Date(Date.now() - minutesAgo * 60000).toISOString(),
    content_hash: `c-${title}-${body}`, norm_hash: `n-${title}-${body}`, simhash: storyHash(title, body) };
}

const ok = (source, items, extra = {}) => ({ source_id: source, outcome: 'ok', http_status: 200, etag: '"e1"', body_hash: 'b1',
  health: { status: 'active', event: null, failures: 0, next_check_s: 60, failed: false }, items, ...extra });

async function addSource(id, extra = {}) {
  await q(`insert into sources (id, name, feed_url, kind, interval_s, settles_series, status)
           values ($1, $1, 'http://newsroom:8370/feeds/' || $1, $2, $3, $4, $5)`,
  [id, extra.kind || 'news', extra.interval_s || 60, extra.settles || [], extra.status || 'active']);
}

test.before(async () => {
  if (skip) return;
  db = new Client({ connectionString: URL });
  await db.connect();
});
test.after(async () => { if (db) await db.end(); });

test('claim_due_sources hands each due source to one poll only', { skip }, async () => {
  await fresh();
  await addSource('a');
  await addSource('b');
  await addSource('c', { status: 'paused' });
  const first = await q('select id from claim_due_sources(false, 50) order by id');
  assert.deepEqual(first.map((r) => r.id), ['a', 'b']);
  assert.equal((await q('select * from claim_due_sources(false, 50)')).length, 0, 'not due again until the interval passes');
  assert.equal((await q('select * from claim_due_sources(true, 50)')).length, 2, 'force ignores the interval, never paused sources');
});

test('ingest_batch clusters copies, ignores the backlog, and returns real edits with the old text', { skip }, async () => {
  await fresh();
  await addSource('wire');
  await addSource('ledger');
  const wire = item('w1', 'Heat advisory issued for Port Calder as temperatures climb', 'The Weather Service issued a heat advisory for Port Calder on Sunday, saying afternoon temperatures could climb into the upper 40s.');
  const copy = item('l1', wire.title, wire.body.replace('temperatures', 'temperatues'));
  const old = item('w0', 'Container volumes steady', 'Volumes held steady.', 3000);
  const settings = { cluster_window_hours: 6, simhash_max_distance: 6, max_item_age_minutes: 120 };
  const r1 = await fn('ingest_batch', { settings, results: [ok('wire', [wire, old]), ok('ledger', [copy])] });
  assert.equal(r1.new_items.length, 2);
  assert.deepEqual(r1.new_items.map((i) => i.is_lead), [true, false]);
  assert.equal(r1.new_items[0].cluster_id, r1.new_items[1].cluster_id);
  assert.deepEqual((await q("select status from items where guid_key = 'g:w0'"))[0], { status: 'stale' });
  const [src] = await q("select etag, last_body_hash, last_outcome from sources where id = 'wire'");
  assert.deepEqual(src, { etag: '"e1"', last_body_hash: 'b1', last_outcome: 'ok' });

  const same = await fn('ingest_batch', { settings, results: [ok('wire', [{ ...wire, content_hash: 'tracking-param-changed' }])] });
  assert.deepEqual([same.new_items.length, same.changed_items.length], [0, 0]);

  const edited = { ...wire, title: 'Heat advisory extended for Port Calder', norm_hash: 'n-edited', content_hash: 'c-edited' };
  const r2 = await fn('ingest_batch', { settings, results: [ok('wire', [edited])] });
  assert.equal(r2.changed_items.length, 1);
  assert.equal(r2.changed_items[0].old_title, wire.title);
  assert.equal(r2.changed_items[0].item_revision, 2);
  assert.equal((await q('select count(*)::int as n from item_revisions'))[0].n, 1);
});

test('failures are counted and logged, but never overwrite the last good validators', { skip }, async () => {
  await fresh();
  await addSource('n');
  await fn('ingest_batch', { results: [ok('n', [])] });
  const fail = { source_id: 'n', outcome: 'http_error', http_status: 500, detail: 'HTTP 500', etag: null, body_hash: 'bad',
    health: { status: 'degraded', event: 'degraded', failures: 3, next_check_s: 240, failed: true }, items: [] };
  await fn('ingest_batch', { results: [fail] });
  const [s] = await q("select status, etag, last_body_hash, consecutive_failures, last_error from sources where id = 'n'");
  assert.deepEqual(s, { status: 'degraded', etag: '"e1"', last_body_hash: 'b1', consecutive_failures: 3, last_error: 'HTTP 500' });
  assert.deepEqual((await q('select kind, reason from health_events')), [{ kind: 'degraded', reason: 'HTTP 500' }]);
  assert.deepEqual((await q('select outcome from fetches order by id')).map((r) => r.outcome), ['ok', 'http_error']);
});

test('claim_alert allows one alert per story, market and revision, even from overlapping polls', { skip }, async () => {
  await fresh();
  await addSource('bes', { kind: 'official', settles: ['ECCPI'] });
  const r = await fn('ingest_batch', { results: [ok('bes', [item('cpi', 'Consumer Price Index rose 0.4%', 'Up 0.4 percent.')])] });
  const lead = r.new_items[0];
  const claim = { kind: 'alert', cluster_id: lead.cluster_id, item_id: lead.item_id, revision: 1, push: { title: 't', message: 'm', priority: 1 },
    rows: [{ ticker: 'ECCPI-26NOV-T0.3', label: 'edge', verified: true, side: 'yes', ask_ticks: 6200 }] };
  const a = await fn('claim_alert', claim);
  const b = await fn('claim_alert', claim);
  assert.ok(a.push_id);
  assert.deepEqual(a.push, claim.push);
  assert.equal(b.push_id, null);
  assert.equal((await q('select count(*)::int as n from pushes'))[0].n, 1);
  const c = await fn('claim_alert', { ...claim, revision: 2 });
  assert.ok(c.push_id, 'a material update is a new revision and may alert again');
  await fn('record_push', { push_id: a.push_id, ok: true, request_id: 'req-1', http_status: 200, remaining: 9999 });
  assert.ok((await q('select accepted_at from pushes where id = $1', [a.push_id]))[0].accepted_at);
  const prior = await fn('record_matches', { clusters: [lead.cluster_id] });
  assert.deepEqual(prior.prior.map((p) => [p.ticker, p.revision]), [['ECCPI-26NOV-T0.3', 2]]);
});

test('health_tick: silence, trials, notices once, budget warnings once per budget', { skip }, async () => {
  await fresh();
  await addSource('quiet');
  await q("update sources set typical_gap_s = 600, last_new_item_at = now() - interval '3 hours' where id = 'quiet'");
  await q("insert into sources (id, name, feed_url, status, origin, trial_until, proposed_for) values ('disc-a', 'A', 'http://a', 'trial', 'discovery', now() - interval '1 minute', 'WXHIGHLO'), ('disc-b', 'B', 'http://b', 'trial', 'discovery', now() - interval '1 minute', 'WXHIGHLO')");
  await q("insert into fetches (source_id, outcome) values ('disc-a', 'ok')");
  await q("update sources set consecutive_failures = 2 where id = 'disc-b'");
  await q("insert into ai_calls (purpose, model, cost_usd) values ('match', 'm', 17)");
  const t1 = await fn('health_tick', { silence_multiple: 4, silence_floor_minutes: 30, budget_monthly_usd: 20, warn_thresholds: [50, 80, 100] });
  assert.deepEqual(t1.events.map((e) => [e.source_id, e.kind]).sort(), [['disc-a', 'activated'], ['disc-b', 'trial_failed'], ['quiet', 'degraded']]);
  assert.deepEqual(t1.budget.map((b) => b.threshold), [50, 80]);
  assert.deepEqual((await q("select id, status, interval_s from sources where origin = 'discovery' order by id")), [
    { id: 'disc-a', status: 'active', interval_s: 300 }, { id: 'disc-b', status: 'retired', interval_s: 300 }]);
  const t2 = await fn('health_tick', { budget_monthly_usd: 20 });
  assert.deepEqual([t2.events.length, t2.budget.length], [0, 0]);
  const t3 = await fn('health_tick', { budget_monthly_usd: 30 });
  assert.deepEqual(t3.budget.map((b) => b.threshold), [50], 'a raised budget re-arms its own thresholds');
});

test('apply_panel upserts from the Sheet and retires rows that disappeared; sync_markets reports gaps', { skip }, async () => {
  await fresh();
  const src = (id, settles = []) => ({ id, name: id, feed_url: `http://f/${id}`, kind: 'official', interval_s: 30, settles_series: settles, status: 'active' });
  const p1 = await fn('apply_panel', { sources: [src('a', ['S1']), src('b')], watchlist: [{ series_ticker: 'S1', aliases: ['one'] }, { series_ticker: 'S2', aliases: ['two'] }], settings: { budget_monthly_usd: 12 } });
  assert.equal(p1.health.length, 2);
  await fn('apply_panel', { sources: [src('a', ['S1'])], watchlist: [{ series_ticker: 'S1' }, { series_ticker: 'S2' }], settings: {} });
  assert.deepEqual((await q('select id, status from sources order by id')), [{ id: 'a', status: 'active' }, { id: 'b', status: 'retired' }]);
  assert.deepEqual((await q("select value from settings where key = 'budget_monthly_usd'"))[0].value, 12);
  const m = (ticker, series) => ({ ticker, series_ticker: series, event_ticker: series, title: ticker, status: 'active', rules_primary: 'r', rules_secondary: '', rules_hash: 'h', strike_type: 'greater', floor_strike: 1, terms: { phrases: [], terms: [] } });
  const s1 = await fn('sync_markets', { series: ['S1', 'S2'], markets: [m('S1-A', 'S1'), m('S2-A', 'S2')] });
  assert.equal(s1.new_markets.length, 2);
  assert.deepEqual(s1.gaps.map((g) => g.series_ticker), ['S2'], 'S1 has a settlement source, S2 has nothing');
  const s2 = await fn('sync_markets', { series: ['S1', 'S2'], markets: [m('S1-A', 'S1')] });
  assert.equal(s2.new_markets.length, 0);
  assert.equal((await q("select status from markets where ticker = 'S2-A'"))[0].status, 'closed');
});

test('record_discovery starts trials for passing candidates and logs the rest', { skip }, async () => {
  await fresh();
  await fn('record_discovery', { ledger: [{ purpose: 'discover', model: 'm', input_tokens: 10, output_tokens: 5, cost_usd: 0.00001 }], candidates: [
    { series_ticker: 'WXHIGHLO', url: 'http://n/feeds/good', name: 'Good', verdict: 'trial', reasons: [], source_id: 'disc-good', trial_hours: 0.01 },
    { series_ticker: 'WXHIGHLO', url: 'http://n/feeds/stale', name: 'Stale', verdict: 'rejected', reasons: ['no items from the last 24 hours'] }] });
  const [s] = await q('select status, origin, proposed_for, settles_series from sources');
  assert.deepEqual(s, { status: 'trial', origin: 'discovery', proposed_for: 'WXHIGHLO', settles_series: [] });
  assert.equal((await q('select count(*)::int as n from discovery_log'))[0].n, 2);
  const plan = (await q('select discovery_plan() as r'))[0].r;
  assert.equal(plan.checked_today, 2);
  assert.ok(plan.tried_urls.includes('http://n/feeds/stale'));
});
