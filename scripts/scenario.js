'use strict';
// Drives the synthetic world against a running stack: resets it, plays timeline
// steps, triggers workflows through their webhooks and waits for them to settle.
// Used by scripts/cli.js, scripts/smoke.sh and the end-to-end tests. URLs default
// to the host ports in docker-compose.yml; the cli container overrides them.

const { Client } = require('pg');

const port = (name, def) => process.env[name] || def;
const URLS = {
  n8n: process.env.N8N_URL || `http://localhost:${port('N8N_PORT', 5682)}`,
  newsroom: process.env.NEWSROOM_URL || `http://localhost:${port('NEWSROOM_PORT', 8370)}`,
  kalshi: process.env.KALSHI_SIM_URL || `http://localhost:${port('KALSHI_SIM_PORT', 8371)}`,
  model: process.env.MODEL_STUB_URL || `http://localhost:${port('MODEL_STUB_PORT', 8372)}`,
  pushover: process.env.PUSHOVER_STUB_URL || `http://localhost:${port('PUSHOVER_STUB_PORT', 8373)}`,
  sheets: process.env.SHEETS_STUB_URL || `http://localhost:${port('SHEETS_STUB_PORT', 8374)}`,
};
const DB = process.env.ENGINE_DATABASE_URL ||
  `postgresql://engine:${process.env.POSTGRES_PASSWORD || 'engine'}@localhost:${port('POSTGRES_PORT', 5652)}/alerts`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, url, body) {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function query(sql, params = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
}

const one = async (sql, params) => (await query(sql, params))[0];
const trigger = (path, body = {}) => http('POST', `${URLS.n8n}/webhook/${path}`, body);

// Everything a workflow run can change, except the fetch log and panel syncs,
// which the schedules keep moving on their own.
const FINGERPRINT = `
  select concat_ws('/',
    (select count(*) || ':' || coalesce(sum(revision), 0) from items),
    (select count(*) from match_results), (select count(*) from alerts),
    (select count(*) || ':' || count(accepted_at) from pushes), (select count(*) from ai_calls),
    (select count(*) || ':' || count(notified_at) from health_events), (select count(*) from budget_notices),
    (select count(*) || ':' || count(*) filter (where status = 'active') from markets), (select count(*) from discovery_log),
    (select string_agg(id || '=' || status, ',' order by id) from sources)) as f`;

async function settle({ since = null, minFetches = 0, quietMs = 4000, timeoutMs = 120000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const { f } = await one(FINGERPRINT);
    const fetched = since ? Number((await one('select count(*) as n from fetches where at >= $1', [since])).n) : minFetches;
    if (f !== last) {
      last = f;
      stableSince = Date.now();
    } else if (fetched >= minFetches && Date.now() - stableSince >= quietMs) {
      return;
    }
    await sleep(500);
  }
  throw new Error(`stack did not settle within ${timeoutMs / 1000}s`);
}

async function poll({ times = 1 } = {}) {
  for (let i = 0; i < times; i++) {
    const since = (await one('select now() as t')).t;
    const { n } = await one("select count(*) as n from sources where status in ('active', 'degraded', 'trial')");
    await trigger('alerts/poll', { force: true });
    await settle({ since, minFetches: Number(n) });
  }
}

async function syncPanel() {
  const before = Number((await one('select count(*) as n from panel_syncs')).n);
  await trigger('alerts/panel');
  const deadline = Date.now() + 60000;
  while (Number((await one('select count(*) as n from panel_syncs')).n) <= before) {
    if (Date.now() > deadline) throw new Error('control panel sync did not run');
    await sleep(500);
  }
  await settle({ quietMs: 2000 });
}

const syncMarkets = async () => { await trigger('alerts/markets'); await settle(); };
const checkHealth = async () => { await trigger('alerts/health'); await settle({ quietMs: 3000 }); };
const discover = async () => { await trigger('alerts/discover'); await settle({ quietMs: 5000 }); };
const step = (n) => http('POST', `${URLS.newsroom}/_control/step/${n}`);
const listSeries = (series) => http('POST', `${URLS.kalshi}/_control/list-series/${series}`);
const setSetting = (key, value) => http('POST', `${URLS.sheets}/_control/set`, { tab: 'Settings', key, column: 'Value', value });
const feedMode = (feed, mode) => http('POST', `${URLS.newsroom}/_control/mode/${feed}`, { mode });
const pushes = () => http('GET', `${URLS.pushover}/_control/messages`);
const modelCalls = () => http('GET', `${URLS.model}/_control/calls`);
const kalshiCalls = () => http('GET', `${URLS.kalshi}/_control/calls`);
const newsroomState = () => http('GET', `${URLS.newsroom}/_control/state`);

async function canary() {
  const posted = await http('POST', `${URLS.newsroom}/_control/canary`);
  await poll();
  return posted;
}

const TABLES = ['alerts', 'pushes', 'match_results', 'ai_cache', 'ai_calls', 'item_revisions', 'items', 'clusters', 'fetches',
  'health_events', 'budget_notices', 'discovery_log', 'panel_syncs', 'workflow_errors', 'markets', 'watchlist', 'sources'];

// A clean world: stand-ins reset, engine tables emptied (settings kept), the
// Sheet and the markets loaded, and one poll to absorb every feed's backlog.
async function reset() {
  for (const u of [URLS.newsroom, URLS.kalshi, URLS.model, URLS.pushover, URLS.sheets]) await http('POST', `${u}/_control/reset`);
  await query(`truncate ${TABLES.join(', ')} restart identity cascade`);
  await syncPanel();
  await syncMarkets();
  await poll();
  await http('POST', `${URLS.pushover}/_control/reset`);
  await http('POST', `${URLS.model}/_control/reset`);
}

const pct = (p, col) => `round(percentile_cont(${p}) within group (order by ${col})::numeric, 1)`;

// Source-to-phone delay by source, split by hop, from the timestamps on every
// first alert of each story (updates are timed from the edit, not the story).
// For the canary, the posting instant is in the item's title, so the first hop
// is purely the wait for the next check.
async function latency() {
  return query(`
    with a as (
      select distinct on (al.push_id) al.*, p.accepted_at, s.id as source, s.kind,
             case when s.kind = 'canary' then substring(i.title from 'Canary check (.*)$')::timestamptz else al.published_at end as origin
        from alerts al join pushes p on p.id = al.push_id join items i on i.id = al.item_id join sources s on s.id = i.source_id
       where p.accepted_at is not null and al.revision = 1)
    select source, kind, count(*)::int as alerts,
           ${pct(0.5, 'extract(epoch from first_seen_at - origin)')} as seen_p50_s,
           ${pct(0.9, 'extract(epoch from first_seen_at - origin)')} as seen_p90_s,
           ${pct(0.5, 'extract(epoch from accepted_at - first_seen_at)')} as processing_p50_s,
           ${pct(0.9, 'extract(epoch from accepted_at - first_seen_at)')} as processing_p90_s,
           ${pct(0.5, 'extract(epoch from accepted_at - sent_at)')} as push_p50_s,
           ${pct(0.5, 'extract(epoch from accepted_at - origin)')} as total_p50_s,
           ${pct(0.9, 'extract(epoch from accepted_at - origin)')} as total_p90_s
      from a group by source, kind order by kind, source`);
}

module.exports = {
  URLS, DB, http, query, one, trigger, settle, poll, syncPanel, syncMarkets, checkHealth, discover, step, listSeries,
  setSetting, feedMode, pushes, modelCalls, kalshiCalls, newsroomState, canary, reset, latency, sleep,
};
