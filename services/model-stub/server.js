'use strict';
// An offline stand-in for the Anthropic Messages API, so the stack and CI run
// without a key or a bill. It answers the engine's two requests (match stories
// to markets; propose feeds for a series) from world/judgments.json and
// world/discovery.json, in the same response shape as the real API, with token
// counts estimated at four characters a token so the budget ledger moves.
// Point LLM_BASE_URL at https://api.anthropic.com to use the real model instead.

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const WORLD = process.env.WORLD_DIR || path.join(__dirname, '..', '..', 'world');
const PORT = Number(process.env.PORT || 8372);
const judgments = JSON.parse(fs.readFileSync(path.join(WORLD, 'judgments.json'), 'utf8')).rules;
const discovery = JSON.parse(fs.readFileSync(path.join(WORLD, 'discovery.json'), 'utf8'));

let outage = false;
let log = [];

function judge(story) {
  const text = `${story.title || ''} ${story.text || ''}`;
  const rule = judgments.find((r) => String(story.url || '').includes(r.url_contains) &&
    (!r.text_contains || text.includes(r.text_contains)));
  return {
    story_id: story.story_id,
    markets: (story.candidate_markets || []).map((m) => {
      const j = rule && rule.markets[m.ticker];
      if (!j) return { ticker: m.ticker, affected: false, direction: 'unclear', relevance: 0.05, quoted_clause: '', reported_value: null, reason: 'The story does not bear on how this market settles.' };
      return { ticker: m.ticker, affected: j.affected, direction: j.direction, relevance: j.relevance, quoted_clause: j.clause, reported_value: j.value, reason: j.reason };
    }),
  };
}

function respond(req, res, payload) {
  const text = JSON.stringify(payload);
  const inputChars = JSON.stringify(req.body.system || '').length + JSON.stringify(req.body.messages || []).length;
  res.json({
    id: `msg_stub_${Date.now().toString(36)}`,
    type: 'message',
    role: 'assistant',
    model: req.body.model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: Math.ceil(inputChars / 4), output_tokens: Math.ceil(text.length / 4) },
  });
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.post('/v1/messages', (req, res) => {
  if (!req.get('x-api-key')) return res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: 'x-api-key header is required' } });
  if (outage) return res.status(529).json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  const format = req.body.output_config && req.body.output_config.format;
  if (!format || format.type !== 'json_schema') return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'output_config.format json_schema expected' } });
  let content;
  try {
    content = JSON.parse(req.body.messages[0].content);
  } catch {
    return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'user content is not JSON' } });
  }
  if (String(req.body.system || '').startsWith('You find public news')) {
    log.push({ at: new Date().toISOString(), purpose: 'discover', series: content.series });
    return respond(req, res, { candidates: discovery[content.series] || [] });
  }
  const stories = content.stories || [];
  log.push({ at: new Date().toISOString(), purpose: 'match', stories: stories.map((s) => s.story_id) });
  return respond(req, res, { stories: stories.map(judge) });
});

app.post('/_control/outage', (req, res) => {
  outage = Boolean(req.body && req.body.on);
  res.json({ outage });
});
app.post('/_control/reset', (req, res) => {
  outage = false;
  log = [];
  res.json({ ok: true });
});
app.get('/_control/calls', (req, res) => res.json(log));

if (require.main === module) app.listen(PORT, () => console.log(`model stand-in on :${PORT}`));
module.exports = { app, judge };
