'use strict';
// Turns the once-a-minute health and budget check into Pushover notices: one per
// outage, one per recovery, one when a trial source goes live or fails, and one per
// budget threshold per month.

const out = (json) => ({ json });
const usd = (x) => `$${Number(x).toFixed(Number(x) < 1 ? 4 : 2)}`;

function notices(items) {
  const r = (items[0] && items[0].json && items[0].json.r) || {};
  const list = [];
  for (const e of r.events || []) {
    if (e.kind === 'degraded') {
      list.push({ title: `Feed down: ${e.name}`, message: `${e.reason || 'failing'}\nStill retrying with backoff. You'll get one notice when it recovers.`, priority: 0 });
    } else if (e.kind === 'recovered') {
      list.push({ title: `Feed back: ${e.name}`, message: 'Fetching and parsing normally again.', priority: -1 });
    } else if (e.kind === 'activated') {
      list.push({ title: `New source live: ${e.name}`, message: `Proposed for ${e.proposed_for || 'a coverage gap'}. ${e.reason}. It doesn't count as a settlement source until you add the series to its Settles series cell.`, priority: -1 });
    } else if (e.kind === 'trial_failed') {
      list.push({ title: `Trial failed: ${e.name}`, message: e.reason || 'trial failed', priority: -1 });
    }
  }
  for (const b of r.budget || []) {
    const at100 = Number(b.threshold) >= 100;
    list.push({
      title: at100 ? 'AI paused: monthly budget reached' : `AI spend at ${b.threshold}% of budget`,
      message: `${usd(b.spend)} of ${usd(b.budget)} this month.` + (at100
        ? ' New stories go out as keyword matches, not checked by the model, until you raise budget_monthly_usd in the Settings tab.'
        : ''),
      priority: at100 ? 1 : 0,
    });
  }
  return list.map((n) => out({ kind: 'health', html: 0, ...n }));
}

module.exports = { notices };
