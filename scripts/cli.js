#!/usr/bin/env node
'use strict';
// Operator commands for the local stack. Run through Compose so the URLs resolve
// inside the network:  docker compose run --rm cli <command>
//
//   reset                 clean world: stand-ins reset, tables emptied, Sheet and markets loaded
//   step <1|2|3>          play a step of the scripted timeline in the newsroom
//   poll [times]          poll every source now (force) and wait for the alerts to settle
//   canary                post a canary item at a known instant, then poll
//   panel | markets | health | discover
//                         run that workflow now and wait for it to settle
//   list-series <SERIES>  make a series' markets appear on the Kalshi stand-in
//   set <key> <value>     change a setting in the Sheet's Settings tab, then sync
//   mode <feed> <mode>    ok | http500 | markup_changed for a newsroom feed
//   alerts                the Pushover messages received so far
//   latency               source-to-phone delay by source and hop

const s = require('./scenario');

function table(rows) {
  if (!rows.length) return '(none)';
  const cols = Object.keys(rows[0]);
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (vals) => vals.map((v, i) => String(v ?? '').padEnd(width[i])).join('  ');
  return [line(cols), line(width.map((w) => '-'.repeat(w))), ...rows.map((r) => line(cols.map((c) => r[c])))].join('\n');
}

async function main([cmd, ...args]) {
  switch (cmd) {
    case 'reset': await s.reset(); return 'reset: stand-ins and tables cleared, Sheet and markets loaded, backlog absorbed';
    case 'step': return JSON.stringify(await s.step(args[0]));
    case 'poll': await s.poll({ times: Number(args[0] || 1) }); return 'poll: settled';
    case 'canary': return JSON.stringify(await s.canary());
    case 'panel': await s.syncPanel(); return 'control panel: synced';
    case 'markets': await s.syncMarkets(); return 'markets: synced';
    case 'health': await s.checkHealth(); return 'health: checked';
    case 'discover': await s.discover(); return 'discovery: done';
    case 'list-series': return JSON.stringify(await s.listSeries(args[0]));
    case 'set': await s.setSetting(args[0], args[1]); await s.syncPanel(); return `set ${args[0]} = ${args[1]}`;
    case 'mode': return JSON.stringify(await s.feedMode(args[0], args[1]));
    case 'alerts':
      return table((await s.pushes()).map((m) => ({ received_at: m.received_at, priority: m.priority, device: m.device || '', title: m.title.slice(0, 90) })));
    case 'latency': return table(await s.latency());
    default:
      throw new Error(`unknown command: ${cmd || '(none)'}; see the comment at the top of scripts/cli.js`);
  }
}

main(process.argv.slice(2)).then((out) => console.log(out), (e) => {
  console.error(e.message);
  process.exit(1);
});
