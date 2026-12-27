'use strict';
// Feed health. Every fetch ends in one outcome. Errors, unparseable bodies and
// parses that yield nothing all count as failures, because a redesigned page
// usually returns 200 with markup the reader no longer understands. A source is
// degraded after errors_to_degrade failures in a row and produces one notice;
// the first good fetch after that produces one recovery notice.

const FAILURES = new Set(['http_error', 'network_error', 'parse_error', 'empty']);

// response: { statusCode, body, headers, error } from the HTTP node
function classify(response, parse) {
  if (!response || response.error || response.statusCode === undefined) {
    return { kind: 'network_error', detail: (response && response.error) || 'no response' };
  }
  const code = Number(response.statusCode);
  if (code === 304) return { kind: 'not_modified' };
  if (code < 200 || code >= 300) return { kind: 'http_error', detail: `HTTP ${code}` };
  if (parse && parse.unchanged) return { kind: 'unchanged_body' };
  if (parse && parse.error) return { kind: 'parse_error', detail: parse.error };
  if (!parse || !parse.items || parse.items.length === 0) return { kind: 'empty', detail: 'parsed to zero items' };
  return { kind: 'ok' };
}

// source: { status, consecutive_failures, interval_s }
function nextHealth(source, outcome, settings) {
  const limit = Number(settings.errors_to_degrade || 3);
  const failed = FAILURES.has(outcome.kind);
  const failures = failed ? Number(source.consecutive_failures || 0) + 1 : 0;
  let status = source.status;
  let event = null;
  if (failed && failures >= limit && status === 'active') {
    status = 'degraded';
    event = 'degraded';
  } else if (failed && failures >= limit && status === 'trial') {
    status = 'retired';
    event = 'trial_failed';
  } else if (!failed && status === 'degraded' && (outcome.kind === 'ok' || Number(source.consecutive_failures || 0) > 0)) {
    // A source degraded by errors is back on any good answer; one degraded by
    // silence is back only when it carries new content again.
    status = 'active';
    event = 'recovered';
  }
  const interval = Number(source.interval_s || 60);
  const backoff = failed ? Math.min(interval * 2 ** Math.min(failures - 1, 4), 900) : interval;
  return { status, event, failures, next_check_s: backoff, failed };
}

module.exports = { classify, nextHealth, FAILURES };
