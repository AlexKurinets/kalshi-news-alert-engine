'use strict';
// The Google Sheet control panel. read() turns the Sources, Watchlist and Settings
// tabs into validated rows (a bad row is reported and skipped, never guessed at);
// write() turns the database snapshot into the Alerts, Health and Discovered tabs.

const out = (json) => ({ json });

const SETTINGS = {
  shortlist_min_score: [1, 20], relevance_min: [0, 1], edge_min_cents: [0, 50], edge_min_contracts: [1, 10000],
  depth_window_cents: [0, 20], budget_monthly_usd: [0, 10000], discovery_max_per_day: [0, 20], trial_hours: [0, 168],
  stories_per_request: [1, 20],
};
const KINDS = new Set(['official', 'news', 'canary']);

const snake = (h) => String(h || '').trim().toLowerCase().replace(/\([^)]*\)/g, '').trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function table(values) {
  const [head, ...rows] = values || [];
  if (!head) return [];
  const keys = head.map(snake);
  return rows
    .filter((r) => r.some((c) => String(c ?? '').trim() !== ''))
    .map((r, n) => Object.fromEntries([['_row', n + 2], ...keys.map((k, i) => [k, String(r[i] ?? '').trim()])]));
}

function tab(response, name) {
  const vr = (response.valueRanges || []).find((v) => String(v.range || '').replace(/'/g, '').startsWith(`${name}!`));
  return vr ? vr.values || [] : null;
}

function read(items) {
  const response = items[0].json;
  const problems = [];
  const sourcesTab = tab(response, 'Sources');
  if (!sourcesTab || sourcesTab.length < 2) throw new Error('Sources tab is missing or empty; refusing to retire every source');

  const sources = [];
  for (const r of table(sourcesTab)) {
    const where = `Sources row ${r._row}`;
    const interval = Number(r.check_every || r.interval_s);
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(r.id)) problems.push(`${where}: ID must be lower-case letters, digits and hyphens`);
    else if (!/^https?:\/\/\S+$/.test(r.feed_url)) problems.push(`${where}: Feed URL must start with http:// or https://`);
    else if (!KINDS.has(r.kind)) problems.push(`${where}: Kind must be official, news or canary`);
    else if (!Number.isFinite(interval) || interval < 15) problems.push(`${where}: Check every must be at least 15 seconds`);
    else {
      sources.push({
        id: r.id, name: r.name || r.id, feed_url: r.feed_url, kind: r.kind, category: r.category || null,
        interval_s: Math.round(interval), settles_series: list(r.settles_series).map((s) => s.toUpperCase()),
        status: r.status === 'paused' ? 'paused' : 'active',
      });
    }
  }

  const watchlist = table(tab(response, 'Watchlist') || []).map((r) => ({
    series_ticker: String(r.series || r.series_ticker).toUpperCase(),
    category: r.category || null,
    aliases: list(r.aliases),
    active: !/^(no|false|0)$/i.test(r.active || 'yes'),
  })).filter((w) => w.series_ticker);

  const settings = {};
  for (const r of table(tab(response, 'Settings') || [])) {
    const range = SETTINGS[r.key];
    if (!range) {
      problems.push(`Settings row ${r._row}: ${r.key} is not a setting the Sheet controls`);
      continue;
    }
    const v = Number(r.value);
    if (!Number.isFinite(v) || v < range[0] || v > range[1]) {
      problems.push(`Settings row ${r._row}: ${r.key} must be a number from ${range[0]} to ${range[1]}`);
      continue;
    }
    settings[r.key] = v;
  }
  return [out({ sources, watchlist, settings, problems })];
}

function pad(values, rows, width) {
  const body = values.slice(0, rows);
  while (body.length < rows) body.push(new Array(width).fill(''));
  return body;
}

const c = (ticks) => (ticks === null || ticks === undefined ? '' : Number((Number(ticks) / 100).toFixed(1)));

// Rows are padded with blanks to a fixed height so a shorter list clears what a
// longer one left behind.
function write(items) {
  const r = items[0].json.r || {};
  const alerts = (r.alerts || []).map((a) => [a.sent_at || '', a.ticker, a.label, a.side || '', c(a.ask_ticks),
    a.depth === null || a.depth === undefined ? '' : Number(a.depth), a.why || '', a.revision, a.reverses ? 'yes' : '', a.source, a.title, a.url || '']);
  const health = (r.health || []).map((h) => [h.id, h.status, h.last_outcome || '', h.failures, h.last_ok_at || '', h.last_error || '', h.interval_s]);
  const found = (r.discovered || []).map((d) => [d.id, d.name, d.feed_url, d.status, d.proposed_for || '', d.added_at || '']);
  return [out({
    valueInputOption: 'RAW',
    data: [
      { range: 'Alerts!A1', values: [['Sent (UTC)', 'Market', 'Label', 'Side', 'Ask (cents)', 'Depth', 'Why not an edge', 'Revision', 'Reverses', 'Source', 'Story', 'Link'], ...pad(alerts, 200, 12)] },
      { range: 'Health!A1', values: [['Source', 'Status', 'Last outcome', 'Failures in a row', 'Last good fetch', 'Last error', 'Check every (s)'], ...pad(health, 100, 7)] },
      { range: 'Discovered!A1', values: [['ID', 'Name', 'Feed URL', 'Status', 'Proposed for', 'Added'], ...pad(found, 50, 6)] },
    ],
  })];
}

module.exports = { read, write, table, SETTINGS };
