'use strict';
// Source discovery. For each series with no plausible coverage, the model proposes
// up to three feeds; each candidate is fetched and judged once (it must parse, be
// fresh and carry an on-topic item) and only then starts a trial. A day's total is
// capped by discovery_max_per_day, and nothing runs past the AI budget.

const { parseFeed } = require('../lib/feeds');
const { trialVerdict } = require('../lib/discovery');
const { callCost, aiPaused } = require('../lib/budget');
const { parseModelResponse } = require('../lib/check');

const out = (json) => ({ json });

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['candidates'],
  properties: {
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['url', 'name', 'why'],
        properties: { url: { type: 'string' }, name: { type: 'string' }, why: { type: 'string' } },
      },
    },
  },
};

const SYSTEM = [
  'You find public news and data feeds (RSS, Atom or JSON Feed) for a trading desk that watches Kalshi markets.',
  'Given a series of markets and their titles, propose up to three feed URLs that would publish the information',
  'these markets settle on, or timely news about it. Prefer the official source named in the rules. Return only',
  'URLs you have reason to believe are feeds, not ordinary web pages.',
].join('\n');

function planDiscovery(items, ctx) {
  const { settings } = ctx.node('Load settings');
  const plan = (items[0] && items[0].json && items[0].json.r) || {};
  const capacity = Number(settings.discovery_max_per_day || 5) - Number(plan.checked_today || 0);
  if (capacity <= 0 || aiPaused(Number(plan.spend || 0), Number(settings.budget_monthly_usd || 0))) return [];
  return (plan.gaps || []).slice(0, capacity).map((g) => out({
    series_ticker: g.series_ticker,
    category: g.category,
    markets: g.markets || [],
    request: {
      model: settings.model,
      max_tokens: 2000,
      system: SYSTEM,
      messages: [{ role: 'user', content: JSON.stringify({ series: g.series_ticker, aliases: g.aliases, markets: (g.markets || []).map((m) => ({ ticker: m.ticker, title: m.title })) }) }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      ...(settings.discovery_web_search ? { tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }] } : {}),
    },
  }));
}

function readProposals(items, ctx) {
  const { settings } = ctx.node('Load settings');
  const plan = ctx.all('Plan discovery');
  const known = new Set([...(ctx.node('Discovery plan').r.known_urls || []), ...(ctx.node('Discovery plan').r.tried_urls || [])]);
  const capacity = Number(settings.discovery_max_per_day || 5) - Number(ctx.node('Discovery plan').r.checked_today || 0);
  const ledger = [];
  const candidates = [];
  plan.forEach((p, i) => {
    const response = items[i] ? items[i].json : null;
    const usage = (response && response.usage) || {};
    try {
      const parsed = parseModelResponse(response);
      ledger.push({ purpose: 'discover', model: settings.model, input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0, cost_usd: callCost(usage, settings.model, settings.model_prices), ok: true });
      for (const c of parsed.candidates || []) {
        const url = String(c.url || '').trim();
        if (!/^https?:\/\/\S+$/.test(url) || known.has(url)) continue;
        known.add(url);
        candidates.push({ series_ticker: p.series_ticker, category: p.category, url, name: String(c.name || url).slice(0, 80), markets: p.markets });
      }
    } catch (e) {
      ledger.push({ purpose: 'discover', model: settings.model, input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0, cost_usd: 0, ok: false, detail: e.message.slice(0, 300) });
    }
  });
  return [out({ ledger, candidates: candidates.slice(0, Math.max(0, capacity)) })];
}

function expandCandidates(items, ctx) {
  return (ctx.node('Read proposals').candidates || []).map((c) => out(c));
}

const slug = (s) => String(s).toLowerCase().replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);

function judgeTrials(items, ctx) {
  const { settings } = ctx.node('Load settings');
  const cands = ctx.all('Expand candidates');
  if (items.length !== cands.length) throw new Error(`got ${items.length} fetches for ${cands.length} candidates`);
  const now = ctx.now();
  const judged = cands.map((cand, i) => {
    const j = items[i].json || {};
    const response = j.error ? { error: j.error.message || String(j.error) } : { statusCode: j.statusCode, body: j.body };
    let parsed = {};
    if (response.statusCode >= 200 && response.statusCode < 300) {
      try {
        parsed = parseFeed(typeof response.body === 'string' ? response.body : JSON.stringify(response.body));
      } catch (e) {
        parsed = { error: e.message };
      }
    }
    const verdict = trialVerdict({ response, parsed, gapMarkets: cand.markets, now, maxAgeHours: 24, minScore: Number(settings.shortlist_min_score || 4) });
    return {
      series_ticker: cand.series_ticker, category: cand.category, url: cand.url, name: cand.name,
      verdict: verdict.pass ? 'trial' : 'rejected', reasons: verdict.reasons,
      source_id: verdict.pass ? `disc-${slug(cand.url)}` : null, trial_hours: Number(settings.trial_hours || 24),
    };
  });
  return [out({ candidates: judged })];
}

function digest(items, ctx) {
  const judged = ctx.node('Judge trials').candidates || [];
  if (!judged.length) return [];
  const trials = judged.filter((c) => c.verdict === 'trial');
  const rejected = judged.filter((c) => c.verdict !== 'trial');
  const lines = [];
  for (const t of trials) lines.push(`Trial started for ${t.series_ticker}: ${t.name} (${t.url}), ${t.trial_hours} h`);
  for (const r of rejected) lines.push(`Rejected for ${r.series_ticker}: ${r.url} (${r.reasons.join('; ')})`);
  return [out({ kind: 'discovery', title: `Source discovery: ${trials.length} on trial, ${rejected.length} rejected`, message: lines.join('\n').slice(0, 1024), html: 0, priority: -1 })];
}

module.exports = { planDiscovery, readProposals, expandCandidates, judgeTrials, digest, SCHEMA };
