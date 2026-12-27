'use strict';
// Source discovery's first gate. A candidate the model proposes is only worth a
// trial if it fetches, parses, has items from the last trial window and at least
// one of them shortlists to the market it was found for. Passing this starts the
// trial; the poller then has to fetch it cleanly until trial_until before the
// health workflow activates it. Finding a URL never counts as monitoring.

const { shortlist } = require('./shortlist');

function trialVerdict({ response, parsed, gapMarkets, now, maxAgeHours, minScore }) {
  const reasons = [];
  const code = response && response.statusCode !== undefined ? Number(response.statusCode) : null;
  if (code === null) reasons.push(`fetch failed: ${(response && response.error) || 'no response'}`);
  else if (code < 200 || code >= 300) reasons.push(`fetch returned HTTP ${code}`);
  if (!reasons.length && parsed.error) reasons.push(`not a feed: ${parsed.error}`);
  const items = (parsed && parsed.items) || [];
  if (!reasons.length && items.length === 0) reasons.push('feed has no items');
  const cutoff = Date.parse(now) - maxAgeHours * 3600 * 1000;
  const fresh = items.filter((i) => i.published_at && Date.parse(i.published_at) >= cutoff);
  if (!reasons.length && fresh.length === 0) reasons.push(`no items from the last ${maxAgeHours} hours`);
  const onTopic = fresh.filter((i) =>
    shortlist({ title: i.title, body: i.summary }, gapMarkets, { minScore, maxCandidates: 1 }).candidates.length > 0);
  if (!reasons.length && onTopic.length === 0) reasons.push('no recent item matches the market it was proposed for');
  return { pass: reasons.length === 0, reasons, items: items.length, fresh: fresh.length, on_topic: onTopic.length };
}

module.exports = { trialVerdict };
