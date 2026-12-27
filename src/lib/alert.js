'use strict';
// Builds the Pushover message for one story revision. Pushover limits: title 250
// characters, message 1,024, url 512, url_title 100. html=1 lets the market links
// be tappable. Priority 1 only when at least one market passed the edge test.

const { cents } = require('./pricing');

const NOT_VERIFIED = 'Relevant news: trading advantage not verified';
const KEYWORD_ONLY = 'Keyword match only: the AI budget is used up, so this was not checked against the rules';
const MAX_MARKETS = 4;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const c = (ticks) => (ticks === null || ticks === undefined ? '-' : `${Number(cents(ticks).toFixed(1))}\u00a2`);
const hhmmss = (iso) => (iso ? String(iso).slice(11, 19) : '--:--:--');

function clip(s, n) {
  const t = String(s ?? '');
  return t.length <= n ? t : t.slice(0, n - 1) + '\u2026';
}

function marketUrl(template, market) {
  return String(template || '').replace('{series}', String(market.series_ticker).toLowerCase())
    .replace('{ticker}', market.ticker);
}

function bookLine(q) {
  if (!q) return 'no orderbook';
  return `YES ${c(q.yes.bid)} bid / ${c(q.yes.ask)} ask \u00b7 NO ${c(q.no.bid)} / ${c(q.no.ask)} \u00b7 ` +
    `depth YES ${q.yes.depth}, NO ${q.no.depth}`;
}

function verdictLine(d) {
  if (d.verified) {
    return `<b>EDGE after fees:</b> buy ${d.side.toUpperCase()} at ${c(d.ask)}, fee ${c(d.fee_per_contract)}, ` +
      `${c(d.left)} left, ${d.depth} contracts`;
  }
  return `Not verified: ${esc(d.why)}`;
}

// story: { title, url, source_name, published_at, first_seen_at, revision, update_of, kind }
// rows: [{ market, result, quote, decision, reverses }]
function composeAlert({ story, rows, settings, keywordOnly = false }) {
  const ordered = [...rows].sort((a, b) =>
    Number(b.decision.verified) - Number(a.decision.verified) ||
    Number(Boolean(b.reverses)) - Number(Boolean(a.reverses)) ||
    (b.result.relevance || 0) - (a.result.relevance || 0) ||
    (a.market.ticker < b.market.ticker ? -1 : 1));
  const anyEdge = ordered.slice(0, MAX_MARKETS).some((r) => r.decision.verified);

  // Fit Pushover's 1,024 characters: drop the Why lines first, then markets from
  // the bottom of the list (they stay in the Alerts tab), never the header.
  const render = (count, withWhy) => {
    const shown = ordered.slice(0, count);
    const lines = [];
    if (story.update_of) {
      lines.push(`<b>UPDATE</b> to the alert sent at ${hhmmss(story.update_of.sent_at)} UTC`);
      for (const r of shown.filter((x) => x.reverses)) lines.push(`<b>Reverses:</b> ${esc(r.market.ticker)} now points to ${r.decision.side.toUpperCase()}`);
    }
    lines.push(keywordOnly ? KEYWORD_ONLY : anyEdge ? '<b>Edge found after fees (see below)</b>' : NOT_VERIFIED);
    for (const r of shown) {
      lines.push('');
      lines.push(`<b>${esc(r.market.ticker)}</b> ${esc(clip(r.market.yes_sub_title || r.market.title, 60))}`);
      lines.push(bookLine(r.quote));
      lines.push(keywordOnly ? 'Not checked by the model' : verdictLine(r.decision));
      if (!keywordOnly && r.result.quoted_clause) lines.push(`Rule: "${esc(clip(r.result.quoted_clause, 110))}"`);
      if (!keywordOnly && withWhy && r.result.reason) lines.push(`Why: ${esc(clip(r.result.reason, 140))}`);
      lines.push(`<a href="${esc(marketUrl(settings.market_url_template, r.market))}">Open market</a>`);
    }
    if (ordered.length > count) lines.push(`+${ordered.length - count} more in the Alerts tab`);
    lines.push('');
    lines.push(`${esc(story.source_name)} \u00b7 published ${hhmmss(story.published_at)} \u00b7 seen ${hhmmss(story.first_seen_at)} UTC`);
    return { message: lines.join('\n'), shown };
  };
  let count = Math.min(MAX_MARKETS, ordered.length);
  let r = render(count, true);
  if (r.message.length > 1024) r = render(count, false);
  while (r.message.length > 1024 && count > 1) r = render(--count, false);
  const message = clip(r.message, 1024);
  const shown = r.shown;
  const prefix = story.update_of ? 'UPDATE: ' : '';
  const payload = {
    title: clip(prefix + story.title, 250),
    message,
    html: 1,
    url: clip(story.url, 512),
    url_title: 'Open the story',
    priority: story.kind === 'canary' ? -2 : anyEdge ? 1 : 0,
    timestamp: Math.floor(Date.parse(story.first_seen_at || story.published_at || 0) / 1000) || undefined,
  };
  if (story.kind === 'canary' && settings.canary_device) payload.device = settings.canary_device;
  return { payload, any_edge: anyEdge, shown: shown.map((r) => r.market.ticker) };
}

module.exports = { composeAlert, NOT_VERIFIED, KEYWORD_ONLY, marketUrl };
