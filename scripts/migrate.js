#!/usr/bin/env node
'use strict';
// Applies the schema and functions and writes the settings every workflow reads
// at the start of a run. Service URLs and the model are refreshed from the
// environment on each start; tunables keep whatever the Sheet or a person set.

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

function settingsFromEnv(env) {
  return {
    refresh: {
      llm_base_url: env.LLM_BASE_URL || 'http://model-stub:8372',
      kalshi_base_url: env.KALSHI_BASE_URL || 'http://kalshi-sim:8371/trade-api/v2',
      pushover_base_url: env.PUSHOVER_BASE_URL || 'http://pushover-stub:8373',
      sheets_base_url: env.SHEETS_BASE_URL || 'http://sheets-stub:8374',
      spreadsheet_id: env.SPREADSHEET_ID || 'local-control-panel',
      model: env.ENGINE_MODEL || 'claude-haiku-5-5',
      canary_device: env.CANARY_DEVICE || 'canary-listener',
      discovery_web_search: env.DISCOVERY_WEB_SEARCH === 'true',
    },
    keep: {
      effort: 'low',
      max_tokens: 4000,
      stories_per_request: 6,
      shortlist_min_score: 3,
      shortlist_max_candidates: 8,
      relevance_min: 0.5,
      simhash_max_distance: 6,
      cluster_window_hours: 6,
      max_item_age_minutes: 120,
      depth_window_cents: 3,
      edge_min_cents: 5,
      edge_min_contracts: 50,
      budget_monthly_usd: 20,
      warn_thresholds: [50, 80, 100],
      errors_to_degrade: 3,
      silence_multiple: 4,
      silence_floor_minutes: 30,
      discovery_max_per_day: 5,
      trial_hours: 24,
      market_url_template: 'https://kalshi.com/markets/{series}',
      // Anthropic list prices per million tokens; update with the price page.
      model_prices: {
        'claude-haiku-5-5': { input_per_mtok: 0.1, output_per_mtok: 0.5 },
        'claude-sonnet-5-6': { input_per_mtok: 2, output_per_mtok: 10 },
      },
    },
  };
}

async function migrate(url, env = process.env) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const dir = path.join(__dirname, '..', 'db', 'migrations');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
    }
    const { refresh, keep } = settingsFromEnv(env);
    for (const [k, v] of Object.entries(refresh)) {
      await client.query('insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value', [k, JSON.stringify(v)]);
    }
    for (const [k, v] of Object.entries(keep)) {
      await client.query('insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do nothing', [k, JSON.stringify(v)]);
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  const url = process.env.ENGINE_DATABASE_URL;
  if (!url) {
    console.error('ENGINE_DATABASE_URL is not set');
    process.exit(2);
  }
  migrate(url).then(() => console.log('migrated'), (e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { migrate, settingsFromEnv };
