'use strict';
// Read feeds: pairs each HTTP response with the source it was fetched for, skips
// bodies identical to the last one, parses, normalizes and fingerprints items,
// and works out each source's health. One output item for the whole poll.

const { sha256Hex } = require('../lib/sha256');
const { parseFeed } = require('../lib/feeds');
const { itemKey, canonicalUrl, normalizeForHash } = require('../lib/normalize');
const { storyHash } = require('../lib/simhash');
const { classify, nextHealth } = require('../lib/health');

const out = (json) => ({ json });

function header(resp, name) {
  const h = (resp && resp.headers) || {};
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key ? String(h[key]) : null;
}

function normalizeResponse(j) {
  if (!j) return { error: 'no response' };
  if (j.error) return { error: typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error) };
  if (j.statusCode === undefined) return { error: 'no status code' };
  return { statusCode: Number(j.statusCode), headers: j.headers || {}, body: typeof j.body === 'string' ? j.body : j.body === undefined || j.body === null ? '' : JSON.stringify(j.body) };
}

function storedItem(i) {
  const title = i.title || '';
  const body = i.summary || '';
  return {
    guid_key: itemKey({ guid: i.guid, link: i.link, title }),
    url: i.link ? canonicalUrl(i.link) : null,
    title,
    body,
    published_at: i.published_at,
    content_hash: sha256Hex(`${title}\n${body}\n${i.link || ''}`),
    norm_hash: sha256Hex(normalizeForHash(`${title} ${body}`)),
    simhash: storyHash(title, body),
  };
}

function readOne(src, raw, settings) {
  const response = normalizeResponse(raw);
  let parse = null;
  let bodyHash = null;
  if (response.statusCode >= 200 && response.statusCode < 300) {
    bodyHash = sha256Hex(response.body);
    if (src.last_body_hash && bodyHash === src.last_body_hash) {
      parse = { unchanged: true };
    } else {
      try {
        parse = { items: parseFeed(response.body).items };
      } catch (e) {
        parse = { error: e.message };
      }
    }
  }
  const outcome = classify(response, parse);
  const health = nextHealth(src, outcome, settings);
  return {
    source_id: src.id,
    outcome: outcome.kind,
    detail: outcome.detail || null,
    http_status: response.statusCode === undefined ? null : response.statusCode,
    etag: header(response, 'etag'),
    last_modified: header(response, 'last-modified'),
    body_hash: bodyHash,
    health,
    items: outcome.kind === 'ok' ? parse.items.map(storedItem) : [],
  };
}

function run(items, ctx) {
  const { settings } = ctx.node('Load context');
  const sources = ctx.all('Claim due sources');
  if (items.length !== sources.length) throw new Error(`got ${items.length} responses for ${sources.length} sources`);
  const results = sources.map((src, i) => readOne(src, items[i].json, settings));
  return [out({
    settings: {
      cluster_window_hours: settings.cluster_window_hours,
      simhash_max_distance: settings.simhash_max_distance,
      max_item_age_minutes: settings.max_item_age_minutes,
    },
    results,
  })];
}

module.exports = { run, readOne, storedItem };
