'use strict';
// 64-bit simhash over word pairs of the cleaned title and lead. Two outlets
// running the same wire story land a few bits apart; unrelated stories land
// about 32 bits apart. Values are stored in Postgres as signed bigint.

const { normalizeForHash } = require('./normalize');

const MASK = (1n << 64n) - 1n;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

function fnv1a64(str) {
  let h = FNV_OFFSET;
  for (const ch of str) {
    let c = ch.codePointAt(0);
    // fold to bytes the cheap way; inputs are already normalized to ASCII
    while (c > 0) {
      h ^= BigInt(c & 0xff);
      h = (h * FNV_PRIME) & MASK;
      c >>= 8;
    }
  }
  return h;
}

function shingles(text) {
  const words = text.split(' ').filter(Boolean);
  if (words.length < 2) return words;
  const out = [];
  for (let i = 0; i < words.length - 1; i++) out.push(words[i] + ' ' + words[i + 1]);
  return out;
}

// The text a story is fingerprinted on: its title and the first 400 characters
// of its body, so a trailing "Updated at" line or a footer doesn't move it.
function fingerprintText(title, body) {
  return normalizeForHash(`${title || ''} ${String(body || '').slice(0, 400)}`);
}

function simhash64(text) {
  const v = new Array(64).fill(0);
  for (const s of shingles(text)) {
    const h = fnv1a64(s);
    for (let i = 0; i < 64; i++) v[i] += (h >> BigInt(i)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let i = 0; i < 64; i++) if (v[i] > 0) out |= 1n << BigInt(i);
  return out;
}

function toSigned64(u) {
  const x = BigInt(u) & MASK;
  return x >= 1n << 63n ? x - (1n << 64n) : x;
}

function hamming(a, b) {
  let x = (BigInt(a) ^ BigInt(b)) & MASK;
  let c = 0;
  while (x) {
    x &= x - 1n;
    c++;
  }
  return c;
}

// Signed decimal string, ready for a bigint column.
function storyHash(title, body) {
  return toSigned64(simhash64(fingerprintText(title, body))).toString();
}

module.exports = { simhash64, hamming, toSigned64, storyHash, fingerprintText };
