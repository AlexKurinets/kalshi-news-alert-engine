'use strict';
// A small reader for RSS 2.0, Atom and JSON Feed. n8n Cloud doesn't allow npm
// modules in Code nodes, so this stays dependency-free. It is deliberately
// strict about structure: a truncated document is an error, and a document that
// parses but yields no items is reported as empty, which the feed health rules
// count as a failure (a redesigned page often looks exactly like that).

const { cleanText } = require('./normalize');

class FeedParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeedParseError';
    this.code = 'PARSE';
  }
}

const unCdata = (s) => String(s ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

function first(xml, tags) {
  for (const tag of tags) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = xml.match(re);
    if (m) return unCdata(m[1]).trim();
  }
  return null;
}

function blocks(xml, tag) {
  return xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'gi')) || [];
}

function atomLink(entry) {
  const links = entry.match(/<link\b[^>]*>/gi) || [];
  let fallback = null;
  for (const l of links) {
    const href = (l.match(/\bhref\s*=\s*"([^"]*)"/i) || l.match(/\bhref\s*=\s*'([^']*)'/i) || [])[1];
    if (!href) continue;
    const rel = (l.match(/\brel\s*=\s*"([^"]*)"/i) || [])[1];
    if (!rel || rel === 'alternate') return href;
    fallback = fallback || href;
  }
  return fallback;
}

function isoOrNull(s) {
  if (!s) return null;
  const t = Date.parse(String(s).trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function item(fields) {
  return {
    guid: fields.guid ? cleanText(fields.guid) : null,
    link: fields.link ? cleanText(fields.link) : null,
    title: cleanText(fields.title || ''),
    summary: cleanText(fields.summary || ''),
    published_at: isoOrNull(fields.published),
  };
}

function parseRss(text) {
  if (!/<\/rss>\s*$/i.test(text) && !/<\/rdf:RDF>\s*$/i.test(text)) throw new FeedParseError('RSS document is truncated');
  if (!/<channel[\s>]/i.test(text)) throw new FeedParseError('RSS document has no channel');
  return blocks(text, 'item').map((b) => item({
    guid: first(b, ['guid']),
    link: first(b, ['link']),
    title: first(b, ['title']),
    summary: first(b, ['content:encoded', 'description']),
    published: first(b, ['pubDate', 'dc:date']),
  }));
}

function parseAtom(text) {
  if (!/<\/feed>\s*$/i.test(text)) throw new FeedParseError('Atom document is truncated');
  return blocks(text, 'entry').map((b) => item({
    guid: first(b, ['id']),
    link: atomLink(b),
    title: first(b, ['title']),
    summary: first(b, ['content', 'summary']),
    published: first(b, ['published', 'updated']),
  }));
}

function parseJsonFeed(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new FeedParseError('JSON Feed is not valid JSON: ' + e.message);
  }
  if (!doc || !Array.isArray(doc.items)) throw new FeedParseError('JSON Feed has no items array');
  return doc.items.map((i) => item({
    guid: i.id,
    link: i.url || i.external_url,
    title: i.title,
    summary: i.content_text || i.content_html || i.summary,
    published: i.date_published || i.date_modified,
  }));
}

// Returns { format, items }. Throws FeedParseError for anything that isn't a feed.
function parseFeed(body) {
  const text = String(body ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new FeedParseError('empty body');
  let format;
  let items;
  if (text[0] === '{') {
    format = 'json';
    items = parseJsonFeed(text);
  } else if (/<rss[\s>]/i.test(text) || /<rdf:RDF[\s>]/i.test(text)) {
    format = 'rss';
    items = parseRss(text);
  } else if (/<feed[\s>]/i.test(text)) {
    format = 'atom';
    items = parseAtom(text);
  } else {
    throw new FeedParseError('not RSS, Atom or JSON Feed');
  }
  return { format, items: items.filter((i) => i.title || i.summary) };
}

module.exports = { parseFeed, FeedParseError };
