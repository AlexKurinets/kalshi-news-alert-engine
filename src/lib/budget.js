'use strict';
// AI spend. Every call's usage goes into a ledger priced from the settings, so the
// monthly figure is what the invoice will say to within rounding. Warnings go out
// once per threshold per month; at 100% the poller stops calling the model and
// sends keyword-only alerts until the budget in the Sheet is raised.

function callCost(usage, model, prices) {
  const p = (prices || {})[model];
  if (!p) throw new Error(`no price for model ${model} in settings.model_prices`);
  const input = Number((usage && usage.input_tokens) || 0) + Number((usage && usage.cache_creation_input_tokens) || 0);
  const cached = Number((usage && usage.cache_read_input_tokens) || 0);
  const output = Number((usage && usage.output_tokens) || 0);
  return (input * p.input_per_mtok + cached * (p.cache_read_per_mtok ?? p.input_per_mtok) + output * p.output_per_mtok) / 1e6;
}

function thresholdsCrossed(spend, budget, thresholds, notified) {
  if (!(budget > 0)) return [];
  const done = new Set((notified || []).map(Number));
  return (thresholds || [50, 80, 100]).map(Number)
    .filter((t) => !done.has(t) && spend >= (budget * t) / 100)
    .sort((a, b) => a - b);
}

const aiPaused = (spend, budget) => budget > 0 && spend >= budget;

module.exports = { callCost, thresholdsCrossed, aiPaused };
