'use strict';
// Structural checks on the n8n workflow files: they match their sources, every
// node they connect exists, every credential they name is in the bootstrap
// template, and nothing secret is committed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const dir = path.join(root, 'workflows');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
const wfs = files.map((f) => [f, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]);
const creds = JSON.parse(fs.readFileSync(path.join(root, 'n8n', 'credentials.json'), 'utf8'));

test('workflow files are generated from scripts/build-workflows.mjs and src/', () => {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-workflows.mjs'), '--check'], { stdio: 'pipe' });
});

test('six workflows, unique ids, all published (n8n 2.x runs only a published error workflow), all routed to the error handler', () => {
  assert.equal(files.length, 6);
  const ids = wfs.map(([, w]) => w.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [f, w] of wfs) {
    assert.equal(w.active, true, f);
    if (w.id !== 'ErrorHandler0001') assert.equal(w.settings.errorWorkflow, 'ErrorHandler0001', f);
  }
});

test('connections point at real nodes, and webhook paths are unique', () => {
  const paths = [];
  for (const [f, w] of wfs) {
    const names = new Set(w.nodes.map((n) => n.name));
    for (const [from, c] of Object.entries(w.connections)) {
      assert.ok(names.has(from), `${f}: ${from}`);
      for (const branch of c.main) for (const e of branch) assert.ok(names.has(e.node), `${f}: ${e.node}`);
    }
    for (const n of w.nodes.filter((x) => x.type === 'n8n-nodes-base.webhook')) paths.push(n.parameters.path);
  }
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(paths.sort(), ['alerts/discover', 'alerts/health', 'alerts/markets', 'alerts/panel', 'alerts/poll']);
});

test('every credential a node names is in the bootstrap template', () => {
  const ids = new Set(creds.map((c) => c.id));
  for (const [f, w] of wfs) {
    for (const n of w.nodes) {
      for (const c of Object.values(n.credentials || {})) assert.ok(ids.has(c.id), `${f}: ${n.name} uses ${c.id}`);
    }
  }
});

test('Code nodes name their source module and carry no require() of files or packages at run time', () => {
  for (const [f, w] of wfs) {
    for (const n of w.nodes.filter((x) => x.type === 'n8n-nodes-base.code')) {
      assert.match(n.parameters.jsCode, /^\/\/ source: src\/code-nodes\/[\w.-]+\.js#\w+/, `${f}: ${n.name}`);
      assert.doesNotMatch(n.parameters.jsCode.replace(/require\('\.{1,2}\/[^']+'\)/g, ''), /require\(/, `${f}: ${n.name}`);
    }
  }
});

test('Kalshi is only ever read: no workflow sends a write to it', () => {
  for (const [f, w] of wfs) {
    for (const n of w.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
      const u = String(n.parameters.url);
      if (u.includes('kalshi_base_url')) {
        assert.ok(!n.parameters.method || n.parameters.method === 'GET', `${f}: ${n.name}`);
        assert.doesNotMatch(u, /\/portfolio|\/orders/, `${f}: ${n.name}`);
      }
    }
  }
});

test('no secrets in the repository', () => {
  const out = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const patterns = [/sk-ant-[A-Za-z0-9_-]{10,}/, /ghp_[A-Za-z0-9]{20,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /xox[baprs]-[A-Za-z0-9-]{10,}/];
  for (const f of out) {
    if (f.endsWith('package-lock.json')) continue;
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const p of patterns) assert.doesNotMatch(text, p, f);
  }
});
