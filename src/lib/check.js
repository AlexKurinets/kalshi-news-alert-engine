'use strict';
// Checks on what the model returns. The schema is enforced by the API, but the
// engine still refuses anything it can't verify: a ticker that wasn't offered, a
// relevance outside 0..1, and above all a quoted clause that isn't really in the
// market's rules. A match without a real quote is dropped, never alerted.

const { normalizeForHash } = require('./normalize');

function clauseInRules(clause, market) {
  const c = normalizeForHash(clause);
  if (c.split(' ').length < 3) return false;
  const rules = normalizeForHash(`${market.rules_primary || ''} ${market.rules_secondary || ''}`);
  return ` ${rules} `.includes(` ${c} `);
}

// response: the Messages API response body. Returns the parsed JSON or throws.
function parseModelResponse(response) {
  if (!response || typeof response !== 'object') throw new Error('model response is empty');
  if (response.type === 'error' || response.error) {
    throw new Error(`model error: ${(response.error && response.error.message) || JSON.stringify(response).slice(0, 200)}`);
  }
  if (response.stop_reason && !['end_turn', 'stop_sequence'].includes(response.stop_reason)) {
    throw new Error(`model stopped with ${response.stop_reason}`);
  }
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('model output is not JSON: ' + e.message, { cause: e });
  }
}

// stories: [{ story_id, candidates: [market] }]. Returns Map story_id -> [result].
function checkMatches(parsed, stories) {
  const out = new Map();
  const problems = [];
  const byId = new Map(stories.map((s) => [s.story_id, s]));
  for (const s of (parsed && parsed.stories) || []) {
    const story = byId.get(s.story_id);
    if (!story) {
      problems.push(`unknown story ${s.story_id}`);
      continue;
    }
    const offered = new Map(story.candidates.map((m) => [m.ticker, m]));
    const results = [];
    for (const r of s.markets || []) {
      const market = offered.get(r.ticker);
      if (!market) {
        problems.push(`${s.story_id}: ticker ${r.ticker} was not a candidate`);
        continue;
      }
      const relevance = Number(r.relevance);
      const value = r.reported_value === null || r.reported_value === undefined ? null : Number(r.reported_value);
      results.push({
        ticker: r.ticker,
        affected: r.affected === true,
        direction: ['yes', 'no', 'unclear'].includes(r.direction) ? r.direction : 'unclear',
        relevance: Number.isFinite(relevance) ? Math.min(1, Math.max(0, relevance)) : 0,
        quoted_clause: String(r.quoted_clause || ''),
        clause_ok: r.affected === true ? clauseInRules(r.quoted_clause, market) : false,
        reported_value: Number.isFinite(value) ? value : null,
        reason: String(r.reason || '').slice(0, 240),
      });
    }
    out.set(s.story_id, results);
  }
  for (const s of stories) if (!out.has(s.story_id)) problems.push(`no result for story ${s.story_id}`);
  return { results: out, problems };
}

module.exports = { clauseInRules, parseModelResponse, checkMatches };
