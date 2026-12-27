'use strict';
// Shortlist: the keyword index of open markets decides which stories are worth a
// model call at all, and which markets each one is asked about.

const { shortlist } = require('../lib/shortlist');
const { cacheKey } = require('../lib/prompt');

const out = (json) => ({ json });

function run(items, ctx) {
  const { settings, markets } = ctx.node('Load context');
  const batch = items[0].json;
  const statuses = [];
  const stories = [];
  for (const s of batch.stories) {
    let candidates;
    if (s.source_kind === 'canary') {
      candidates = markets.filter((m) => s.settles_series.includes(m.series_ticker));
    } else {
      candidates = shortlist(s, markets, {
        minScore: Number(settings.shortlist_min_score), maxCandidates: Number(settings.shortlist_max_candidates),
      }).candidates;
    }
    if (!candidates.length) {
      statuses.push({ item_id: s.item_id, status: 'unmatched' });
      continue;
    }
    stories.push({ ...s, candidates, cache_key: cacheKey(s, candidates, settings) });
  }
  return [out({ stories, material: batch.material, statuses, cache_keys: stories.map((s) => s.cache_key) })];
}

module.exports = { run };
