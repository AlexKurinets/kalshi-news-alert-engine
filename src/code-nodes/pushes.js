'use strict';
// Shared by every workflow that sends to Pushover. claimed() keeps the claims that
// actually queued a push (an overlapping poll may have claimed the same alert
// first); results() pairs each Pushover response with the push it answers.

const out = (json) => ({ json });

function claimed(items) {
  return items
    .map((i) => i.json.r || i.json)
    .filter((r) => r && r.push_id !== null && r.push_id !== undefined)
    .map((r) => out({ push_id: r.push_id, push: r.push }));
}

function header(headers, name) {
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

function results(items, ctx, options) {
  const sent = ctx.all(options.from);
  if (sent.length !== items.length) throw new Error(`got ${items.length} Pushover responses for ${sent.length} pushes`);
  return items.map((i, n) => {
    const j = i.json || {};
    const code = j.statusCode === undefined ? null : Number(j.statusCode);
    const body = typeof j.body === 'string' ? safeJson(j.body) : j.body || {};
    const ok = code === 200 && body && Number(body.status) === 1;
    const remaining = header(j.headers, 'x-limit-app-remaining');
    return out({
      push_id: sent[n].push_id,
      ok,
      request_id: body && body.request ? String(body.request) : null,
      http_status: code,
      remaining: remaining === null ? null : Number(remaining),
      error: ok ? null : String((body && body.errors && body.errors.join('; ')) || (j.error && (j.error.message || j.error)) || `HTTP ${code}`).slice(0, 300),
    });
  });
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

module.exports = { claimed, results };
