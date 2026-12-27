'use strict';
// Plan model calls: stories already answered for the same text and markets come
// from the cache; the rest go to the model in batches. Past the monthly budget,
// nothing goes to the model.

const { buildMatchRequest } = require('../lib/prompt');
const { aiPaused } = require('../lib/budget');

const out = (json) => ({ json });

function run(items, ctx) {
  const { settings } = ctx.node('Load context');
  const batch = ctx.node('Shortlist stories');
  const lookup = items[0].json;
  const hits = lookup.hits || {};
  const paused = aiPaused(Number(lookup.spend || 0), Number(settings.budget_monthly_usd || 0));
  const need = batch.stories.filter((s) => !hits[s.cache_key]);
  if (paused || need.length === 0) return [out({ skip: true, paused })];
  const per = Math.max(1, Number(settings.stories_per_request || 6));
  const calls = [];
  for (let i = 0; i < need.length; i += per) {
    const chunk = need.slice(i, i + per);
    calls.push(out({ skip: false, story_ids: chunk.map((s) => s.story_id), request: buildMatchRequest(chunk, settings) }));
  }
  return calls;
}

module.exports = { run };
