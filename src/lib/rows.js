'use strict';
// The markets a story gets alerted on: affected, with a verified quote, and
// relevant enough. A keyword-only story (no model verdict) shows its top two
// shortlisted markets.

function alertRowsFor(s, settings) {
  const minRel = Number(settings.relevance_min || 0.5);
  if (s.keyword_only) return s.candidates.slice(0, 2).map((m) => ({ ticker: m.ticker, result: { affected: true, direction: 'unclear', relevance: 0, quoted_clause: '', clause_ok: false, reported_value: null, reason: '' } }));
  return s.results.filter((r) => r.affected && r.clause_ok && r.relevance >= minRel).map((r) => ({ ticker: r.ticker, result: r }));
}

module.exports = { alertRowsFor };
