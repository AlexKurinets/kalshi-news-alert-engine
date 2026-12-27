'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseFeed } = require('../../src/lib/feeds');
const { canonicalUrl, itemKey, normalizeForHash, cleanText } = require('../../src/lib/normalize');
const { storyHash, hamming, toSigned64 } = require('../../src/lib/simhash');
const { materialChange } = require('../../src/lib/changes');
const { parseBook, quote, takerFeeTicks, toTicks } = require('../../src/lib/pricing');
const { decide, outcomeFromValue } = require('../../src/lib/edge');
const { clauseInRules, checkMatches, parseModelResponse } = require('../../src/lib/check');
const { callCost, thresholdsCrossed, aiPaused } = require('../../src/lib/budget');
const { classify, nextHealth } = require('../../src/lib/health');
const { trialVerdict } = require('../../src/lib/discovery');
const { composeAlert, NOT_VERIFIED } = require('../../src/lib/alert');
const { buildMatchRequest, cacheKey, SCHEMA } = require('../../src/lib/prompt');

const timeline = require('../../world/timeline.json').steps;
const SETTINGS = { edge_min_cents: 5, edge_min_contracts: 50, depth_window_cents: 3, market_url_template: 'https://kalshi.com/markets/{series}', canary_device: 'canary-listener', model: 'claude-haiku-5-5' };

test('feeds: RSS with CDATA, entities and HTML in the description', () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
    <item><guid isPermaLink="false">a-1</guid><title>Rates &amp; prices</title><link>https://x.example.com/a?utm_source=rss</link>
    <pubDate>Mon, 28 Dec 2026 14:02:11 GMT</pubDate><description><![CDATA[<p>Prices rose <b>0.4%</b>.</p>]]></description></item>
  </channel></rss>`;
  const { format, items } = parseFeed(rss);
  assert.equal(format, 'rss');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Rates & prices');
  assert.equal(items[0].summary, 'Prices rose 0.4%.');
  assert.equal(items[0].published_at, '2026-12-28T14:02:11.000Z');
});

test('feeds: Atom picks the alternate link; JSON Feed reads content_text', () => {
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:x,1</id><title>Hold</title>' +
    '<link rel="self" href="https://x.example.com/self"/><link rel="alternate" href="https://x.example.com/a"/>' +
    '<published>2026-12-28T19:00:00Z</published><summary>The Board held.</summary></entry></feed>';
  assert.equal(parseFeed(atom).items[0].link, 'https://x.example.com/a');
  const json = JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', items: [{ id: 'j1', url: 'https://x.example.com/j', title: 'Report', content_text: 'Max 47F.', date_published: '2026-12-28T22:00:00Z' }] });
  assert.equal(parseFeed(json).items[0].summary, 'Max 47F.');
});

test('feeds: truncated XML and non-feeds are errors; a redesigned page parses to zero items', () => {
  assert.throws(() => parseFeed('<rss version="2.0"><channel><item><title>x</title></item>'), /truncated/);
  assert.throws(() => parseFeed('<html><body>Error</body></html>'), /not RSS/);
  assert.throws(() => parseFeed('{"items": '), /not valid JSON/);
  const redesigned = '<rss version="2.0"><channel><title>T</title><entries><article><h2>A</h2></article></entries></channel></rss>';
  assert.equal(parseFeed(redesigned).items.length, 0);
});

test('normalize: canonical URLs drop tracking parameters, fragments and default ports', () => {
  assert.equal(canonicalUrl('HTTPS://News.Example.com:443/a/b/?utm_source=rss&id=7&fbclid=x&b=2#top'), 'https://news.example.com/a/b?b=2&id=7');
  assert.equal(canonicalUrl('https://x.example.com/'), 'https://x.example.com/');
  assert.equal(itemKey({ guid: ' g-1 ', link: 'https://x' }), 'g:g-1');
  assert.equal(itemKey({ guid: '', link: 'https://x.example.com/a?utm_medium=feed' }), 'u:https://x.example.com/a');
  assert.match(itemKey({ title: 'Only a title' }), /^h:[0-9a-f]{32}$/);
  assert.equal(normalizeForHash('High of 46.5°F.  Done!'), 'high of 46.5 f done');
  assert.equal(cleanText('&lt;p&gt;A &amp;amp; B&lt;/p&gt;'), 'A & B');
});

test('simhash: two outlets carrying one wire story land within 6 bits; unrelated stories do not', () => {
  const [wire, copy, festival] = timeline['1'].slice(0, 3).map((s) => s.item);
  assert.ok(hamming(storyHash(wire.title, wire.body), storyHash(copy.title, copy.body)) <= 6);
  assert.ok(hamming(storyHash(wire.title, wire.body), storyHash(festival.title, festival.body)) >= 16);
  assert.equal(storyHash(wire.title, wire.body), storyHash(wire.title, wire.body));
  const signed = BigInt(storyHash(festival.title, festival.body));
  assert.ok(signed >= -(1n << 63n) && signed < 1n << 63n);
  assert.equal(toSigned64((1n << 64n) - 1n), -1n);
});

test('changes: a typo fix is not material; the CPI correction is, for several reasons', () => {
  const copy = timeline['1'][1].item;
  const typoFix = timeline['2'][1];
  assert.deepEqual(materialChange(copy, { title: copy.title, body: typoFix.body }), { material: false, reasons: [] });
  const cpi = timeline['1'][5].item;
  const fix = timeline['2'][0];
  const verdict = materialChange(cpi, { title: fix.title, body: fix.body });
  assert.equal(verdict.material, true);
  for (const r of ['headline', 'numbers', 'correction']) assert.ok(verdict.reasons.includes(r), r);
  assert.deepEqual(materialChange({ title: 'Board to cut', body: 'It will cut.' }, { title: 'Board to cut', body: 'It will not cut.' }).reasons, ['negation']);
});

test('pricing: asks come from the opposite side, as in Kalshi\'s documented example', () => {
  const book = parseBook({ yes_dollars: [['0.0100', '200.00'], ['0.4100', '10.00'], ['0.4200', '13.00']], no_dollars: [['0.0100', '100.00'], ['0.4500', '20.00'], ['0.5600', '17.00']] });
  const q = quote(book, 3);
  assert.equal(q.yes.bid, 4200);
  assert.equal(q.yes.ask, 4400);
  assert.equal(q.no.ask, 5800);
  assert.equal(q.yes.depth, 17); // NO bids at 0.53 or better: only 0.56
  assert.equal(q.no.depth, 23); // YES bids at 0.39 or better: 0.41 and 0.42
  assert.equal(toTicks('0.4250'), 4250);
});

test('pricing: taker fee rounds up to the cent (100 contracts at 50 cents is $1.75)', () => {
  assert.equal(takerFeeTicks(5000, 100), 17500);
  assert.equal(takerFeeTicks(6200, 50), 8300); // 0.8246 -> $0.83
  assert.equal(takerFeeTicks(9700, 50), 1100);
  assert.equal(takerFeeTicks(5000, 1), 200); // 0.0175 -> 2 cents
});

const cpiMarket = (strike) => ({ ticker: `ECCPI-26NOV-T${strike}`, series_ticker: 'ECCPI', strike_type: 'greater', floor_strike: strike });
const T03_BOOK = parseBook({ yes_dollars: [['0.5500', '50'], ['0.5600', '60'], ['0.5800', '80']], no_dollars: [['0.3600', '40'], ['0.3700', '60'], ['0.3800', '140']] });

test('edge: the CPI release from its settlement source is an edge on T0.3 after the fee', () => {
  const d = decide({ market: cpiMarket(0.3), result: { clause_ok: true, reported_value: 0.4, direction: 'yes' }, source: { settles_series: ['ECCPI'] }, quote: quote(T03_BOOK, 3), settings: SETTINGS });
  assert.equal(d.verified, true);
  assert.equal(d.side, 'yes');
  assert.equal(d.ask, 6200);
  assert.equal(d.fee_per_contract, 166);
  assert.equal(d.left, 3634);
  assert.equal(d.depth, 240);
});

test('edge: the same news from another outlet, an unverified quote, a priced-in or thin book are not edges', () => {
  const q = quote(T03_BOOK, 3);
  const base = { market: cpiMarket(0.3), result: { clause_ok: true, reported_value: 0.4, direction: 'yes' }, quote: q, settings: SETTINGS };
  assert.match(decide({ ...base, source: { settles_series: [] } }).why, /settlement source/);
  assert.match(decide({ ...base, result: { ...base.result, clause_ok: false }, source: { settles_series: ['ECCPI'] } }).why, /settling value/);
  const pricedIn = parseBook({ yes_dollars: [['0.9500', '300']], no_dollars: [['0.0300', '200']] });
  assert.match(decide({ ...base, market: cpiMarket(0.2), quote: quote(pricedIn, 3), source: { settles_series: ['ECCPI'] } }).why, /priced in: 2\.8/);
  const thin = parseBook({ yes_dollars: [['0.2500', '30'], ['0.3100', '12']], no_dollars: [['0.6600', '90']] });
  const d = decide({ ...base, market: cpiMarket(0.4), quote: quote(thin, 3), source: { settles_series: ['ECCPI'] } });
  assert.equal(d.side, 'no');
  assert.match(d.why, /thin book: 12 contracts/);
});

test('edge: strike types', () => {
  assert.equal(outcomeFromValue({ strike_type: 'greater', floor_strike: 0.4 }, 0.4), 'no');
  assert.equal(outcomeFromValue({ strike_type: 'greater_or_equal', floor_strike: 0.4 }, 0.4), 'yes');
  assert.equal(outcomeFromValue({ strike_type: 'less', cap_strike: 30 }, 29), 'yes');
  assert.equal(outcomeFromValue({ strike_type: 'between', floor_strike: 40, cap_strike: 41.99 }, 42), 'no');
  assert.equal(outcomeFromValue({ strike_type: 'custom', custom_strike: { value: 0 } }, 0), 'yes');
  assert.equal(outcomeFromValue({ strike_type: 'custom', custom_strike: { value: -25 } }, 0), 'no');
  assert.equal(outcomeFromValue({ strike_type: 'greater', floor_strike: 1 }, null), null);
});

test('check: a quote must really be in the rules; unoffered tickers are dropped', () => {
  const m = { ticker: 'A', rules_primary: 'If the high at Port Calder is greater than 46.5°F, then the market resolves to Yes.', rules_secondary: 'Forecasts do not count.' };
  assert.equal(clauseInRules('is greater than 46.5°F', m), true);
  assert.equal(clauseInRules('is greater than 47°F', m), false);
  assert.equal(clauseInRules('Yes', m), false);
  const { results, problems } = checkMatches({ stories: [{ story_id: 's1', markets: [
    { ticker: 'A', affected: true, direction: 'yes', relevance: 1.4, quoted_clause: 'is greater than 46.5°F', reported_value: null, reason: 'r' },
    { ticker: 'B', affected: true, direction: 'yes', relevance: 0.9, quoted_clause: 'x', reported_value: null, reason: 'r' },
  ] }] }, [{ story_id: 's1', candidates: [m] }]);
  assert.equal(results.get('s1').length, 1);
  assert.equal(results.get('s1')[0].relevance, 1);
  assert.equal(results.get('s1')[0].clause_ok, true);
  assert.match(problems[0], /B was not a candidate/);
  assert.throws(() => parseModelResponse({ type: 'error', error: { message: 'Overloaded' } }), /Overloaded/);
  assert.throws(() => parseModelResponse({ stop_reason: 'max_tokens', content: [] }), /max_tokens/);
});

test('prompt: one request carries every story with its candidates, and the cache key follows the rules wording', () => {
  const m = { ticker: 'A', title: 't', rules_primary: 'p', rules_secondary: 's', rules_hash: 'h1' };
  const req = buildMatchRequest([{ story_id: 's1', title: 'T', body: 'B', candidates: [m] }, { story_id: 's2', title: 'T2', body: 'B2', candidates: [m] }], SETTINGS);
  assert.equal(JSON.parse(req.messages[0].content).stories.length, 2);
  assert.deepEqual(req.output_config.format.schema, SCHEMA);
  const k1 = cacheKey({ norm_hash: 'n' }, [m], SETTINGS);
  assert.equal(k1, cacheKey({ norm_hash: 'n' }, [{ ...m }], SETTINGS));
  assert.notEqual(k1, cacheKey({ norm_hash: 'n' }, [{ ...m, rules_hash: 'h2' }], SETTINGS));
  assert.notEqual(k1, cacheKey({ norm_hash: 'n2' }, [m], SETTINGS));
});

test('budget: Haiku 5.5 list prices, one warning per threshold, paused at 100%', () => {
  const prices = { 'claude-haiku-5-5': { input_per_mtok: 0.1, output_per_mtok: 0.5 } };
  assert.equal(callCost({ input_tokens: 3000, output_tokens: 400 }, 'claude-haiku-5-5', prices), 0.0005);
  assert.throws(() => callCost({}, 'unknown-model', prices), /no price/);
  assert.deepEqual(thresholdsCrossed(16.5, 20, [50, 80, 100], [50]), [80]);
  assert.deepEqual(thresholdsCrossed(25, 20, [50, 80, 100], []), [50, 80, 100]);
  assert.equal(aiPaused(20, 20), true);
  assert.equal(aiPaused(19.99, 20), false);
});

test('health: outcomes, three failures to degrade, recovery and backoff', () => {
  assert.equal(classify({ statusCode: 304 }, null).kind, 'not_modified');
  assert.equal(classify({ statusCode: 500 }, null).kind, 'http_error');
  assert.equal(classify({ error: 'ECONNREFUSED' }, null).kind, 'network_error');
  assert.equal(classify({ statusCode: 200 }, { items: [] }).kind, 'empty');
  assert.equal(classify({ statusCode: 200 }, { unchanged: true }).kind, 'unchanged_body');
  const s = { status: 'active', consecutive_failures: 2, interval_s: 60 };
  const h = nextHealth(s, { kind: 'http_error' }, { errors_to_degrade: 3 });
  assert.deepEqual([h.status, h.event, h.failures, h.next_check_s], ['degraded', 'degraded', 3, 240]);
  assert.equal(nextHealth({ ...s, consecutive_failures: 9 }, { kind: 'empty' }, {}).next_check_s, 900);
  assert.equal(nextHealth({ status: 'degraded', consecutive_failures: 4, interval_s: 60 }, { kind: 'not_modified' }, {}).event, 'recovered');
  assert.equal(nextHealth({ status: 'degraded', consecutive_failures: 0, interval_s: 60 }, { kind: 'not_modified' }, {}).event, null);
  assert.equal(nextHealth({ status: 'trial', consecutive_failures: 2, interval_s: 60 }, { kind: 'http_error' }, {}).status, 'retired');
});

test('discovery: a candidate starts a trial only if it fetches, parses, is fresh and is on topic', () => {
  const markets = [{ ticker: 'WXHIGHLO-26DEC28-T30.5', series_ticker: 'WXHIGHLO', terms: { phrases: ['lake orrin'], terms: ['temperature'] } }];
  const now = '2026-12-26T20:00:00Z';
  const fresh = { items: [{ title: 'Daily Climate Report: Lake Orrin Field', summary: 'Maximum temperature 29F.', published_at: '2026-12-26T17:00:00Z' }] };
  assert.equal(trialVerdict({ response: { statusCode: 200 }, parsed: fresh, gapMarkets: markets, now, maxAgeHours: 24, minScore: 3 }).pass, true);
  const stale = { items: [{ ...fresh.items[0], published_at: '2025-07-01T00:00:00Z' }] };
  assert.match(trialVerdict({ response: { statusCode: 200 }, parsed: stale, gapMarkets: markets, now, maxAgeHours: 24, minScore: 3 }).reasons[0], /last 24 hours/);
  assert.match(trialVerdict({ response: { statusCode: 404 }, parsed: {}, gapMarkets: markets, now, maxAgeHours: 24, minScore: 3 }).reasons[0], /HTTP 404/);
  const offTopic = { items: [{ title: 'Council news', summary: 'Library hours.', published_at: '2026-12-26T17:00:00Z' }] };
  assert.match(trialVerdict({ response: { statusCode: 200 }, parsed: offTopic, gapMarkets: markets, now, maxAgeHours: 24, minScore: 3 }).reasons[0], /matches the market/);
});

test('alert: limits, labels, priority and the update line', () => {
  const market = { ticker: 'ECCPI-26NOV-T0.3', series_ticker: 'ECCPI', yes_sub_title: 'Above 0.3%' };
  const q = quote(T03_BOOK, 3);
  const story = { title: 'Correction: Consumer Price Index rose 0.3% in November', url: 'https://bes.example.com/r', source_name: 'BES', published_at: '2026-12-28T13:30:02Z', first_seen_at: '2026-12-28T13:30:20Z' };
  const verified = { side: 'no', verified: true, ask: 4200, fee_per_contract: 172, left: 5628, depth: 190 };
  const { payload } = composeAlert({ story: { ...story, update_of: { sent_at: '2026-12-28T13:29:00Z' } }, rows: [{ market, quote: q, result: { quoted_clause: 'the corrected figure counts', reason: 'Corrected to 0.3%.', relevance: 0.9 }, decision: verified, reverses: true }], settings: SETTINGS });
  assert.equal(payload.priority, 1);
  assert.ok(payload.title.startsWith('UPDATE: '));
  assert.match(payload.message, /Reverses:<\/b> ECCPI-26NOV-T0.3 now points to NO/);
  assert.match(payload.message, /buy NO at 42\u00a2, fee 1\.7\u00a2, 56\.3\u00a2 left, 190 contracts/);
  assert.ok(payload.message.length <= 1024 && payload.title.length <= 250);
  const plain = composeAlert({ story, rows: [{ market, quote: q, result: { quoted_clause: 'x y z', reason: 'r', relevance: 0.6 }, decision: { side: 'yes', verified: false, why: 'not this market\'s settlement source' } }], settings: SETTINGS }).payload;
  assert.equal(plain.priority, 0);
  assert.ok(plain.message.startsWith(NOT_VERIFIED));
  const canary = composeAlert({ story: { ...story, kind: 'canary' }, rows: [{ market, quote: q, result: {}, decision: { side: 'yes', verified: false, why: 'x' } }], settings: SETTINGS }).payload;
  assert.deepEqual([canary.priority, canary.device], [-2, 'canary-listener']);
  const long = composeAlert({ story: { ...story, title: 'x'.repeat(400) }, rows: Array.from({ length: 6 }, (_, i) => ({ market: { ...market, ticker: `T${i}` }, quote: q, result: { quoted_clause: 'c'.repeat(200), reason: 'r'.repeat(200), relevance: 0.5 }, decision: verified })), settings: SETTINGS }).payload;
  assert.ok(long.title.length <= 250 && long.message.length <= 1024);
  const shownCount = (long.message.match(/Open market/g) || []).length;
  assert.match(long.message, new RegExp(`\\+${6 - shownCount} more in the Alerts tab`));
});
