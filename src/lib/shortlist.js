'use strict';
// The cheap step before any AI call. Each open market carries phrases (its
// series aliases from the Sheet, e.g. "port calder", "consumer price index") and
// terms (content words from its title). A story scores 3 per phrase it contains
// and 1 per term; a series qualifies when one of its markets clears the
// threshold, and then all of that series' open markets become candidates, so the
// model can say which strike the story decides.

const { normalizeForHash } = require('./normalize');

const STOP = new Set(('the a an and or of to in on at for by with from as is be been will would than then ' +
  'that this these those it its into over under above below between about after before during ' +
  'market markets resolves resolve yes no if reported report per day date dec jan feb mar apr may ' +
  'jun jul aug sep oct nov 2026 2027 high low more less greater').split(' '));

const stem = (w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

function words(text) {
  return normalizeForHash(text).split(' ').filter(Boolean).map(stem);
}

function contentTerms(text) {
  return [...new Set(words(text).filter((w) => w.length > 2 && !STOP.has(w) && !/^[\d.%]+$/.test(w)))];
}

// Stored on each market at sync time.
function marketTerms(market, aliases) {
  const phrases = [...new Set((aliases || []).map((a) => words(a).join(' ')).filter(Boolean))];
  const terms = contentTerms(`${market.title || ''} ${market.yes_sub_title || ''}`)
    .filter((t) => !phrases.some((p) => p.split(' ').includes(t)));
  return { phrases, terms };
}

function scoreStory(storyWords, entry) {
  const padded = ` ${storyWords.join(' ')} `;
  const set = new Set(storyWords);
  let score = 0;
  const hits = [];
  for (const p of entry.phrases || []) {
    if (padded.includes(` ${p} `)) {
      score += 3;
      hits.push(p);
    }
  }
  for (const t of entry.terms || []) {
    if (set.has(t)) {
      score += 1;
      hits.push(t);
    }
  }
  return { score, hits };
}

// markets: [{ ticker, series_ticker, terms: {phrases, terms}, ... }]
// Returns { candidates: [market...], scores: {series: score} }.
function shortlist(story, markets, { minScore = 4, maxCandidates = 8 } = {}) {
  const storyWords = words(`${story.title || ''} ${story.body || ''}`);
  const bySeries = new Map();
  for (const m of markets) {
    const { score, hits } = scoreStory(storyWords, m.terms || {});
    const s = bySeries.get(m.series_ticker) || { best: 0, hits: new Set(), markets: [] };
    s.best = Math.max(s.best, score);
    hits.forEach((h) => s.hits.add(h));
    s.markets.push({ market: m, score });
    bySeries.set(m.series_ticker, s);
  }
  const qualifying = [...bySeries.entries()]
    .filter(([, s]) => s.best >= minScore)
    .sort((a, b) => b[1].best - a[1].best || (a[0] < b[0] ? -1 : 1));
  const candidates = [];
  const scores = {};
  for (const [series, s] of qualifying) {
    scores[series] = { score: s.best, hits: [...s.hits].sort() };
    const ordered = s.markets.sort((a, b) => (a.market.ticker < b.market.ticker ? -1 : 1));
    for (const { market } of ordered) {
      if (candidates.length < maxCandidates) candidates.push(market);
    }
  }
  return { candidates, scores };
}

module.exports = { shortlist, marketTerms, contentTerms, words };
