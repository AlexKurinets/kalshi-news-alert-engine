'use strict';
// A stand-in for the part of the Google Sheets API v4 the control-panel workflow
// uses: values:batchGet to read tabs and values:batchUpdate to write them. A
// range is read as its whole tab; a write starting at A1 replaces the tab (the
// workflow pads its rows, so in real Sheets the same write clears old rows too).

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const WORLD = process.env.WORLD_DIR || path.join(__dirname, '..', '..', 'world');
const PORT = Number(process.env.PORT || 8374);
const TOKEN = process.env.SHEETS_TOKEN || 'local-stub-token';

let sheet;
function reset() {
  sheet = JSON.parse(fs.readFileSync(path.join(WORLD, 'sheet.json'), 'utf8'));
}
reset();

const tabOf = (range) => decodeURIComponent(String(range)).split('!')[0].replace(/^'|'$/g, '');
const trimRows = (values) => {
  const rows = (values || []).map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))));
  while (rows.length && rows[rows.length - 1].every((c) => c === '')) rows.pop();
  return rows.map((r) => {
    const out = [...r];
    while (out.length && out[out.length - 1] === '') out.pop();
    return out;
  });
};

const app = express();
app.use(express.json({ limit: '2mb' }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

function auth(req, res, next) {
  if (req.get('authorization') !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } });
  }
  return next();
}

function checkId(req, res) {
  if (req.params[0] !== sheet.spreadsheet_id) {
    res.status(404).json({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
    return false;
  }
  return true;
}

app.get(/^\/v4\/spreadsheets\/([^/]+)\/values:batchGet$/, auth, (req, res) => {
  if (!checkId(req, res)) return undefined;
  const ranges = [].concat(req.query.ranges || []);
  return res.json({
    spreadsheetId: sheet.spreadsheet_id,
    valueRanges: ranges.map((r) => ({ range: r, majorDimension: 'ROWS', values: trimRows(sheet.tabs[tabOf(r)] || []) })),
  });
});

app.post(/^\/v4\/spreadsheets\/([^/]+)\/values:batchUpdate$/, auth, (req, res) => {
  if (!checkId(req, res)) return undefined;
  let cells = 0;
  for (const d of (req.body && req.body.data) || []) {
    const tab = tabOf(d.range);
    if (!sheet.tabs[tab]) return res.status(400).json({ error: { code: 400, message: `Unable to parse range: ${d.range}`, status: 'INVALID_ARGUMENT' } });
    sheet.tabs[tab] = trimRows(d.values);
    cells += (d.values || []).reduce((s, r) => s + r.length, 0);
  }
  return res.json({ spreadsheetId: sheet.spreadsheet_id, totalUpdatedCells: cells });
});

// Test controls: edit a setting, a source row or a watchlist row as a person would.
app.get('/_control/tab/:tab', (req, res) => res.json(sheet.tabs[req.params.tab] || null));
app.post('/_control/set', (req, res) => {
  const { tab, key, column, value } = req.body || {};
  const rows = sheet.tabs[tab];
  if (!rows) return res.status(404).json({ error: 'no such tab' });
  const col = rows[0].indexOf(column);
  const row = rows.find((r, i) => i > 0 && r[0] === key);
  if (col < 0) return res.status(400).json({ error: 'no such column' });
  if (row) row[col] = String(value);
  else {
    const fresh = new Array(rows[0].length).fill('');
    fresh[0] = key;
    fresh[col] = String(value);
    rows.push(fresh);
  }
  return res.json({ ok: true });
});
app.put('/_control/tab/:tab', (req, res) => {
  if (!sheet.tabs[req.params.tab]) return res.status(404).json({ error: 'no such tab' });
  sheet.tabs[req.params.tab] = trimRows((req.body && req.body.values) || []);
  return res.json({ ok: true });
});
app.post('/_control/reset', (req, res) => {
  reset();
  res.json({ ok: true });
});

if (require.main === module) app.listen(PORT, () => console.log(`sheets stand-in on :${PORT}`));
module.exports = { app, reset };
