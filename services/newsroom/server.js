'use strict';
// The newsroom simulator: serves every synthetic feed as RSS, Atom or JSON Feed,
// honours (or, per feed, ignores) ETag and If-Modified-Since, and plays the
// scripted timeline: new stories, same-GUID corrections, typo fixes, feeds that
// start failing or change their markup. POST /_control/canary posts an item at a
// known instant for the latency check.

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const WORLD = process.env.WORLD_DIR || path.join(__dirname, '..', '..', 'world');
const PORT = Number(process.env.PORT || 8370);
const load = (f) => JSON.parse(fs.readFileSync(path.join(WORLD, f), 'utf8'));

let feeds;
const timeline = load('timeline.json').steps;
const applied = new Set();

function reset() {
  const now = Date.now();
  feeds = new Map();
  for (const f of load('sources.json').feeds) {
    feeds.set(f.id, {
      ...f,
      mode: 'ok',
      changed_at: now - 6 * 3600 * 1000,
      items: f.items.map((i) => ({ ...i, published: new Date(now - i.age_minutes * 60000).toISOString() })),
    });
  }
  applied.clear();
}
reset();

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rfc822 = (iso) => new Date(iso).toUTCString();

function render(feed) {
  const items = [...feed.items].sort((a, b) => (a.published < b.published ? 1 : -1));
  const link = (i) => feed.base + i.path;
  if (feed.mode === 'markup_changed') {
    // The redesign: still 200, still "RSS", but the items moved somewhere the
    // reader doesn't look, so a parse yields nothing.
    return { type: 'application/rss+xml', body: `<?xml version="1.0"?><rss version="2.0"><channel><title>${esc(feed.title)}</title><entries>` +
      items.map((i) => `<article><h2>${esc(i.title)}</h2><a href="${esc(link(i))}">read</a></article>`).join('') + '</entries></channel></rss>' };
  }
  if (feed.format === 'json') {
    return { type: 'application/feed+json', body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: feed.title,
      items: items.map((i) => ({ id: i.guid, url: link(i), title: i.title, content_text: i.body, date_published: i.published })) }, null, 1) };
  }
  if (feed.format === 'atom') {
    return { type: 'application/atom+xml', body: `<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><title>${esc(feed.title)}</title><id>${esc(feed.base)}/</id>` +
      `<updated>${new Date(feed.changed_at).toISOString()}</updated>` +
      items.map((i) => `<entry><id>${esc(i.guid)}</id><title>${esc(i.title)}</title><link rel="alternate" href="${esc(link(i))}"/>` +
        `<published>${i.published}</published><updated>${i.updated || i.published}</updated><summary type="html">${esc(i.body)}</summary></entry>`).join('') +
      '</feed>\n' };
  }
  return { type: 'application/rss+xml', body: `<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0"><channel><title>${esc(feed.title)}</title><link>${esc(feed.base)}/</link>` +
    items.map((i) => `<item><guid isPermaLink="false">${esc(i.guid)}</guid><title>${esc(i.title)}</title><link>${esc(link(i))}</link>` +
      `<pubDate>${rfc822(i.published)}</pubDate><description><![CDATA[<p>${i.body}</p>]]></description></item>`).join('') +
    '</channel></rss>\n' };
}

const app = express();
// Validators are the feed's business: Express's automatic weak ETag would make
// every feed conditional, including the ones that are meant to ignore them.
app.set('etag', false);
app.use(express.json());
const stats = { requests: 0, not_modified: 0 };

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/feeds/:id', (req, res) => {
  stats.requests++;
  const feed = feeds.get(req.params.id);
  if (!feed) return res.status(404).type('text/html').send('<html><body>Not found</body></html>');
  if (feed.mode === 'http500') return res.status(500).type('text/html').send('<html><body>Internal Server Error</body></html>');
  const { type, body } = render(feed);
  const etag = `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  const lastModified = new Date(Math.floor(feed.changed_at / 1000) * 1000).toUTCString();
  if (feed.conditional) {
    const inm = req.get('if-none-match');
    const ims = req.get('if-modified-since');
    if ((inm && inm === etag) || (!inm && ims && Date.parse(ims) >= Math.floor(feed.changed_at / 1000) * 1000)) {
      stats.not_modified++;
      return res.status(304).set({ ETag: etag, 'Last-Modified': lastModified }).end();
    }
    res.set({ ETag: etag, 'Last-Modified': lastModified });
  }
  return res.type(type).send(body);
});

function publish(feedId, item, lagSeconds) {
  const feed = feeds.get(feedId);
  if (!feed) throw new Error(`no feed ${feedId}`);
  feed.items.push({ ...item, published: new Date(Date.now() - (lagSeconds || 0) * 1000).toISOString() });
  feed.changed_at = Date.now();
}

function edit(feedId, guid, changes) {
  const feed = feeds.get(feedId);
  const item = feed && feed.items.find((i) => i.guid === guid);
  if (!item) throw new Error(`no item ${guid} in ${feedId}`);
  if (changes.title) item.title = changes.title;
  if (changes.body) item.body = changes.body;
  item.updated = new Date().toISOString();
  feed.changed_at = Date.now();
}

app.post('/_control/step/:n', (req, res) => {
  const steps = timeline[req.params.n];
  if (!steps) return res.status(404).json({ error: 'no such step' });
  if (applied.has(req.params.n)) return res.json({ step: req.params.n, already: true });
  for (const s of steps) {
    if (s.op === 'publish') publish(s.feed, s.item, s.lag_seconds);
    else if (s.op === 'edit') edit(s.feed, s.guid, s);
    else if (s.op === 'mode') feeds.get(s.feed).mode = s.mode;
  }
  applied.add(req.params.n);
  return res.json({ step: req.params.n, ops: steps.length });
});

app.post('/_control/publish/:feed', (req, res) => {
  try {
    publish(req.params.feed, req.body.item, req.body.lag_seconds || 0);
    res.json({ ok: true });
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

app.post('/_control/mode/:feed', (req, res) => {
  const feed = feeds.get(req.params.feed);
  if (!feed) return res.status(404).json({ error: 'no such feed' });
  feed.mode = req.body.mode;
  return res.json({ feed: feed.id, mode: feed.mode });
});

// The canary posts at a known instant, carried to the millisecond in the JSON
// item so the latency report needn't trust a feed's rounded timestamp.
app.post('/_control/canary', (req, res) => {
  const posted = new Date();
  const guid = `canary-${posted.getTime()}`;
  const iso = posted.toISOString();
  publish('canary', { guid, path: `/canary/${guid}`, title: `Canary check ${iso}`, body: `Canary check posted at ${iso}.` }, 0);
  res.json({ guid, posted_at: iso });
});

app.post('/_control/reset', (req, res) => {
  reset();
  stats.requests = 0;
  stats.not_modified = 0;
  res.json({ ok: true });
});

app.get('/_control/state', (req, res) => res.json({
  stats,
  feeds: [...feeds.values()].map((f) => ({ id: f.id, mode: f.mode, items: f.items.length, conditional: f.conditional })),
  applied: [...applied],
}));

if (require.main === module) app.listen(PORT, () => console.log(`newsroom on :${PORT}`));
module.exports = { app, render, reset };
