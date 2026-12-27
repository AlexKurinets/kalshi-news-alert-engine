'use strict';
// A stand-in for Pushover's message API: POST /1/messages.json with form or JSON
// parameters, the documented field limits, the X-Limit-App-* headers and the
// {"status":1,"request":"..."} reply. Every accepted message is kept with the
// instant it arrived, which is the "Pushover accepted" hop in the latency report.

const express = require('express');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8373);
const TOKEN = process.env.PUSHOVER_APP_TOKEN || 'local-app-token';
const USER = process.env.PUSHOVER_USER_KEY || 'local-user-key';
const LIMIT = 10000;

let messages = [];
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.post('/1/messages.json', (req, res) => {
  const p = req.body || {};
  const errors = [];
  if (p.token !== TOKEN) errors.push('application token is invalid');
  if (p.user !== USER) errors.push('user identifier is not a valid user, group, or subscribed user key');
  if (!p.message) errors.push('message cannot be blank');
  if (String(p.title || '').length > 250) errors.push('title is too long');
  if (String(p.message || '').length > 1024) errors.push('message is too long');
  if (String(p.url || '').length > 512) errors.push('url is too long');
  if (String(p.url_title || '').length > 100) errors.push('url_title is too long');
  if (p.priority !== undefined && ![-2, -1, 0, 1, 2].includes(Number(p.priority))) errors.push('priority is invalid');
  if (p.device && !/^[A-Za-z0-9_-]{1,25}(,[A-Za-z0-9_-]{1,25})*$/.test(p.device)) errors.push('device name is invalid');
  const request = crypto.randomUUID();
  res.set({ 'X-Limit-App-Limit': String(LIMIT), 'X-Limit-App-Remaining': String(LIMIT - messages.length - (errors.length ? 0 : 1)),
    'X-Limit-App-Reset': String(Math.floor(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) / 1000)) });
  if (errors.length) return res.status(400).json({ status: 0, errors, request });
  messages.push({
    request, received_at: new Date().toISOString(), title: p.title || '', message: p.message,
    url: p.url || null, url_title: p.url_title || null, priority: Number(p.priority || 0),
    device: p.device || null, html: Number(p.html || 0), timestamp: p.timestamp ? Number(p.timestamp) : null,
  });
  return res.json({ status: 1, request });
});

app.get('/_control/messages', (req, res) => res.json(messages));
app.post('/_control/reset', (req, res) => {
  messages = [];
  res.json({ ok: true });
});

if (require.main === module) app.listen(PORT, () => console.log(`pushover stand-in on :${PORT}`));
module.exports = { app };
