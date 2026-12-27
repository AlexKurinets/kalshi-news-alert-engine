'use strict';
// Start: both triggers land here. A webhook body of {"force": true} polls every
// source now instead of only the ones whose interval has come due.

const out = (json) => ({ json });

function run(items) {
  const j = (items[0] && items[0].json) || {};
  const force = Boolean(j.body && j.body.force);
  return [out({ force, trigger: j.body ? 'webhook' : 'schedule' })];
}

module.exports = { run };
