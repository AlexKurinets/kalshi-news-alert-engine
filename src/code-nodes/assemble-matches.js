'use strict';
// Assemble matches: checks every model answer (quoted clause really in the rules,
// tickers really offered), merges cache hits, prices each call into the ledger.

const { parseModelResponse, checkMatches } = require('../lib/check');
const { callCost } = require('../lib/budget');

const out = (json) => ({ json });

function run(items, ctx) {
  const { settings } = ctx.node('Load context');
  const batch = ctx.node('Shortlist stories');
  const hits = ctx.node('Look up AI cache').hits || {};
  const plan = ctx.all('Plan model calls');
  const paused = plan.length === 1 && plan[0].skip && plan[0].paused;
  const byId = new Map(batch.stories.map((s) => [s.story_id, s]));
  const resultsByStory = new Map();
  const failed = new Map();
  const ledger = [];
  const cacheWrites = [];

  if (!(plan.length === 1 && plan[0].skip)) {
    if (items.length !== plan.length) throw new Error(`got ${items.length} model responses for ${plan.length} requests`);
    plan.forEach((call, i) => {
      const response = items[i].json;
      const stories = call.story_ids.map((id) => byId.get(id));
      const usage = response && response.usage ? response.usage : {};
      try {
        const parsed = parseModelResponse(response);
        const { results, problems } = checkMatches(parsed, stories);
        for (const s of stories) {
          const r = results.get(s.story_id);
          if (r) {
            resultsByStory.set(s.story_id, { results: r, from_cache: false });
            cacheWrites.push({ cache_key: s.cache_key, model: settings.model, result: r });
          } else {
            failed.set(s.story_id, 'no result for this story');
          }
        }
        ledger.push({ purpose: 'match', model: settings.model, stories: stories.length, input_tokens: usage.input_tokens || 0,
          output_tokens: usage.output_tokens || 0, cost_usd: callCost(usage, settings.model, settings.model_prices),
          ok: true, detail: problems.length ? problems.join('; ').slice(0, 500) : null });
      } catch (e) {
        for (const s of stories) failed.set(s.story_id, e.message);
        ledger.push({ purpose: 'match', model: settings.model, stories: stories.length, input_tokens: usage.input_tokens || 0,
          output_tokens: usage.output_tokens || 0, cost_usd: usage.input_tokens ? callCost(usage, settings.model, settings.model_prices) : 0,
          ok: false, detail: e.message.slice(0, 500) });
      }
    });
  }

  const statuses = [...batch.statuses];
  const results = [];
  const stories = [];
  const minRel = Number(settings.relevance_min || 0.5);
  for (const s of batch.stories) {
    let entry = resultsByStory.get(s.story_id);
    if (!entry && hits[s.cache_key]) entry = { results: hits[s.cache_key], from_cache: true };
    if (!entry) {
      // No model verdict (budget used up, or the call failed after retries): the
      // trader still hears about it, clearly marked as a keyword match.
      statuses.push({ item_id: s.item_id, status: 'keyword_only' });
      stories.push({ ...s, keyword_only: true, keyword_reason: paused ? 'budget' : failed.get(s.story_id) || 'no result', results: [] });
      continue;
    }
    for (const r of entry.results) results.push({ ...r, item_id: s.item_id, revision: s.revision, from_cache: entry.from_cache });
    const hit = entry.results.filter((r) => r.affected && r.clause_ok && r.relevance >= minRel);
    statuses.push({ item_id: s.item_id, status: hit.length ? 'matched' : 'not_affected' });
    stories.push({ ...s, keyword_only: false, results: entry.results, from_cache: entry.from_cache });
  }
  return [out({
    stories, material: batch.material, statuses, results, ledger, cache_writes: cacheWrites,
    clusters: [...new Set(stories.map((s) => s.cluster_id))],
  })];
}

module.exports = { run };
