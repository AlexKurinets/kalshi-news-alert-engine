'use strict';
// Text and URL normalization shared by the feed reader, the dedupe keys and the
// shortlist. No globals beyond plain JavaScript, so it runs inside n8n Code nodes
// on n8n Cloud as well as self-hosted.

const { sha256Hex } = require('./sha256');

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...' };

function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

// Inline tags vanish without a trace ("<b>0.4%</b>." stays "0.4%."); block tags
// become a space so paragraphs don't run together.
const INLINE = /<\/?(?:a|abbr|b|code|em|i|small|span|strong|sub|sup|u)\b[^>]*>/gi;

function stripTags(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(INLINE, '')
    .replace(/<[^>]+>/g, ' ');
}

// Readable text: entities decoded (twice, for feeds that escape their HTML), tags
// removed, curly quotes straightened, whitespace collapsed.
function cleanText(s) {
  return decodeEntities(stripTags(decodeEntities(s)))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// The form used for hashing and matching: lower case, letters, digits, decimal
// points and percent signs only. "46.5°F." and "46.5 F" normalize the same way.
function normalizeForHash(s) {
  return cleanText(s)
    .toLowerCase()
    .replace(/[^a-z0-9.%]+/g, ' ')
    .replace(/\.(?=\s|$)/g, ' ')
    .replace(/(^|\s)\.+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|dclid|mc_cid|mc_eid|ref|ref_src|cmp|cmpid|igshid|src)$/i;

// Lower-case scheme and host, default port, fragment and tracking parameters
// removed, remaining parameters sorted, no trailing slash.
function canonicalUrl(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^(https?):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i);
  if (!m) return s;
  const scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase();
  if ((scheme === 'http' && host.endsWith(':80')) || (scheme === 'https' && host.endsWith(':443'))) {
    host = host.replace(/:\d+$/, '');
  }
  let path = m[3] || '';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  const params = (m[4] || '').replace(/^\?/, '').split('&').filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=');
      return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)];
    })
    .filter(([k]) => !TRACKING.test(decodeURIComponent(k)))
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const query = params.length ? '?' + params.map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join('&') : '';
  return `${scheme}://${host}${path}${query}`;
}

// One key per item within a source: the publisher's GUID when it has one,
// otherwise the canonical URL, otherwise a hash of the title.
function itemKey({ guid, link, title }) {
  const g = String(guid ?? '').trim();
  if (g) return 'g:' + g;
  const url = canonicalUrl(link);
  if (url) return 'u:' + url;
  return 'h:' + sha256Hex(normalizeForHash(title)).slice(0, 32);
}

module.exports = { decodeEntities, stripTags, cleanText, normalizeForHash, canonicalUrl, itemKey };
