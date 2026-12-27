'use strict';
// Decides whether an edit to a stored item deserves a new look by the model.
// Material: a changed number, a changed name, a changed negation, a rewritten
// headline, or correction language that wasn't there before. Not material: a
// typo fix, a tracking parameter, whitespace.

const { cleanText, normalizeForHash } = require('./normalize');

const CORRECTION = /\b(correction|corrected|corrects|clarification|clarified|retraction|retracted|updated|update)\b/i;
const NEGATION = /\b(not|no|never|denies|denied|won't|isn't|aren't|wasn't|weren't|without|rejects|rejected|cancels|cancelled|canceled)\b/gi;
const SENTENCE_START = /(^|[.!?]\s+|"\s*)([A-Z][a-zA-Z'-]*)/g;

function numbers(s) {
  return (cleanText(s).match(/[-+]?\d[\d,]*(?:\.\d+)?%?/g) || []).map((n) => n.replace(/,/g, '')).sort();
}

function names(s) {
  const text = cleanText(s);
  const starts = new Set();
  for (const m of text.matchAll(SENTENCE_START)) starts.add(m.index + m[1].length);
  const out = new Set();
  for (const m of text.matchAll(/\b[A-Z][a-zA-Z'-]{1,}\b/g)) {
    if (!starts.has(m.index)) out.add(m[0]);
  }
  return [...out].sort();
}

function negations(s) {
  return (cleanText(s).match(NEGATION) || []).length;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}

// A headline counts as rewritten unless the only difference is one small typo.
function headlineRewritten(oldTitle, newTitle) {
  const a = normalizeForHash(oldTitle).split(' ');
  const b = normalizeForHash(newTitle).split(' ');
  if (a.join(' ') === b.join(' ')) return false;
  if (a.length !== b.length) return true;
  const diffs = a.map((w, i) => [w, b[i]]).filter(([x, y]) => x !== y);
  return !(diffs.length === 1 && diffs[0][0].length >= 4 && levenshtein(diffs[0][0], diffs[0][1]) <= 2);
}

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

function materialChange(prev, next) {
  const oldText = `${prev.title || ''} ${prev.body || ''}`;
  const newText = `${next.title || ''} ${next.body || ''}`;
  const reasons = [];
  if (headlineRewritten(prev.title, next.title)) reasons.push('headline');
  if (!same(numbers(oldText), numbers(newText))) reasons.push('numbers');
  if (!same(names(oldText), names(newText))) reasons.push('names');
  if (negations(oldText) !== negations(newText)) reasons.push('negation');
  if (CORRECTION.test(newText) && !CORRECTION.test(oldText)) reasons.push('correction');
  return { material: reasons.length > 0, reasons };
}

module.exports = { materialChange, numbers, names, levenshtein, headlineRewritten };
