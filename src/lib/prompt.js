'use strict';
// The matching request. One request carries every new story from a poll (up to
// stories_per_request), each with its own shortlisted markets and their rules
// text, so the instructions and schema go once per poll, not once per story.

const { sha256Hex } = require('./sha256');

const PROMPT_VERSION = 'match-v3';

const SYSTEM = [
  'You read breaking news for a trading desk that trades Kalshi event contracts. You never give trading advice.',
  'For each story you get a short list of candidate markets with their rules text. For every candidate, decide',
  'whether the story bears on how that market will settle, as the market\'s rules define settlement.',
  '',
  'Rules:',
  '- affected is true only if the story changes what is known about the outcome as the rules define it. A story',
  '  about the same place or topic that does not bear on the settlement condition is not affected.',
  '- quoted_clause must be copied word for word from the market\'s rules_primary or rules_secondary: the shortest',
  '  clause the story bears on. Use an empty string when affected is false.',
  '- reported_value is the number the story reports for the quantity the market settles on, in the market\'s',
  '  units (degrees, percent, basis points of change), only when the story itself reports it. Otherwise null.',
  '- direction is the side the story makes more likely: yes, no, or unclear.',
  '- relevance is between 0 and 1. reason is one sentence of at most 25 words.',
  '- Return every candidate market for every story, in the JSON schema given.',
].join('\n');

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['stories'],
  properties: {
    stories: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['story_id', 'markets'],
        properties: {
          story_id: { type: 'string' },
          markets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['ticker', 'affected', 'direction', 'relevance', 'quoted_clause', 'reported_value', 'reason'],
              properties: {
                ticker: { type: 'string' },
                affected: { type: 'boolean' },
                direction: { type: 'string', enum: ['yes', 'no', 'unclear'] },
                relevance: { type: 'number' },
                quoted_clause: { type: 'string' },
                reported_value: { type: ['number', 'null'] },
                reason: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
};

// stories: [{ story_id, source_name, url, published_at, title, body, candidates: [market] }]
function buildMatchRequest(stories, settings) {
  const payload = {
    stories: stories.map((s) => ({
      story_id: s.story_id,
      source: s.source_name,
      url: s.url,
      published_at: s.published_at,
      title: s.title,
      text: String(s.body || '').slice(0, 1500),
      candidate_markets: s.candidates.map((m) => ({
        ticker: m.ticker,
        title: m.title,
        rules_primary: m.rules_primary,
        rules_secondary: m.rules_secondary,
      })),
    })),
  };
  return {
    model: settings.model,
    max_tokens: settings.max_tokens || 4000,
    system: SYSTEM,
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
    output_config: { effort: settings.effort || 'low', format: { type: 'json_schema', schema: SCHEMA } },
  };
}

// Same story text against the same markets (same rules wording) with the same
// prompt and model never goes to the model twice.
function cacheKey(story, candidates, settings) {
  const markets = candidates.map((m) => `${m.ticker}:${m.rules_hash}`).sort().join(',');
  return sha256Hex([story.norm_hash, markets, PROMPT_VERSION, settings.model].join('|'));
}

module.exports = { PROMPT_VERSION, SYSTEM, SCHEMA, buildMatchRequest, cacheKey };
