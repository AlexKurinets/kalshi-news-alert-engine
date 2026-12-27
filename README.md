# kalshi-news-alert-engine

A set of n8n workflows that watch a list of news and data feeds, notice new and corrected stories, decide with an LLM which open Kalshi markets each story bears on (the model has to quote the market's own settlement rules, and code checks the quote), read those markets' orderbooks, apply a fee-aware edge test, and push one alert per story to a phone through Pushover. A Google Sheet is the control panel: sources and their check intervals, watched series, thresholds and the AI budget live there, and the alert log and feed health are written back to it. The engine is read-only on Kalshi; there is no code path that places, changes or cancels an order.

This is a reference implementation of the architecture behind an alert engine I built for a small trading firm that trades Kalshi's economics and weather contracts. The production build is under NDA, so a few integrations are abstracted behind adapters: the feeds, Kalshi, the model, Pushover and Google Sheets are stand-in services in the Compose stack, each speaking the real service's API shape. It runs on synthetic data, and every company, place, person, phone number and figure in it is made up.

[![ci](https://github.com/AlexKurinets/kalshi-news-alert-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/AlexKurinets/kalshi-news-alert-engine/actions/workflows/ci.yml)

## Architecture

```mermaid
flowchart LR
  subgraph poller["Poller workflow (every 15 s)"]
    direction LR
    claim["Claim due sources<br/>FOR UPDATE SKIP LOCKED"] --> fetch["Fetch feed<br/>If-None-Match / If-Modified-Since"]
    fetch --> read["Read feeds<br/>parse, hash, simhash, health"]
    read --> ingest["Ingest (SQL)<br/>dedupe, cluster, keep old text"]
    ingest --> select["Select work<br/>new leads + material edits"]
    select --> short["Shortlist<br/>keyword index of open markets"]
    short --> cache{"AI cache /<br/>budget"}
    cache -- miss --> model["Model call<br/>batched, JSON schema"]
    cache -- hit --> assemble
    model --> assemble["Check quotes<br/>against the rules"]
    assemble --> books["Orderbooks<br/>one batched read"]
    books --> price["Price + edge test<br/>asks, depth, taker fee"]
    price --> claimA["Claim alert (SQL)<br/>story x market x revision"]
    claimA --> push["Pushover"]
  end
  sheet[("Google Sheet<br/>control panel")] <--> panel["Control panel sync<br/>every 2 min"]
  markets["Market sync<br/>every 10 min"] --> pg
  health["Health + budget<br/>every minute"] --> push
  discovery["Source discovery<br/>daily, trial first"] --> pg
  panel --> pg[("Postgres<br/>engine state")]
  ingest <--> pg
  claimA <--> pg
  kalshi[("Kalshi REST API<br/>read-only")] --> markets
  kalshi --> books
```

Six workflows live in `workflows/` and import as-is into n8n (self-hosted or Cloud): the poller, the control-panel sync, market sync, health and budget, source discovery, and an error workflow that every other one routes to. The logic of every Code node lives in `src/code-nodes/` and `src/lib/`, where the unit tests exercise it; `scripts/build-workflows.mjs` bundles each node's module into the workflow JSON, because n8n Cloud doesn't let a Code node require files or npm packages. The SQL side of each step is one function in `db/migrations/002_functions.sql`, so a poll's writes are a handful of statements and testable without n8n.

## Design decisions

**Cheap checks first, so frequent polling costs requests, not AI.** Every fetch sends the ETag and Last-Modified it saw last (`Fetch feed` in `workflows/poller.json`); a well-behaved feed answers an unchanged check with a 304 and nothing downstream runs. Feeds that ignore validators are caught by a hash of the body (`src/code-nodes/read-feeds.js`). New items are keyed by GUID or canonical URL with tracking parameters stripped (`src/lib/normalize.js`). In the end-to-end test, a poll with nothing new makes no model call and no Kalshi call.

**One story, one model call, one alert.** A 64-bit simhash of the cleaned title and lead (`src/lib/simhash.js`) groups the same report from several outlets: within 6 bits and 6 hours, an item joins the existing story as a follower (`ingest_batch`). Only the lead goes to the model. In the synthetic world, two outlets' copies of the heat-advisory story land 4 bits apart and the unrelated festival story lands 23 bits away.

**A keyword shortlist decides what is worth a model call.** Each open market carries phrases (its series aliases from the Sheet) and content words from its title (`src/lib/shortlist.js`). A story that scores nothing never reaches the model; one that does is asked only about the markets of the series it hit. The model can still say no: the harbor-festival story shortlists to the Port Calder temperature series and the model rules it not affected.

**The model must quote the rules, and code checks the quote.** Each candidate goes to the model with its `rules_primary` and `rules_secondary` text, and the answer must include the clause the story bears on, copied word for word (`src/lib/prompt.js`). `src/lib/check.js` drops any match whose quote isn't actually in that market's rules. For numeric markets the model returns the reported value and code, not the model, compares it with the strike (`src/lib/edge.js`).

**An edge is claimed only with evidence that accounts for fees.** `decide()` in `src/lib/edge.js` labels an alert an edge only when the story came from the source the Sheet names as that series' settlement source, the reported value decides the market under its strike, the ask on the winning side plus Kalshi's taker fee (round up 0.07 x C x P x (1 - P), priced for 50 contracts) leaves at least 5 cents, and at least 50 contracts are offered within 3 cents of that ask. Everything else says "Relevant news: trading advantage not verified" and says which condition failed. Asks come from the opposite side's bids, since Kalshi's orderbook lists bids only (`src/lib/pricing.js`).

**Corrections are re-read only when they change something.** When a stored item's text changes, `ingest_batch` keeps the old version in `item_revisions` and `src/lib/changes.js` decides whether the edit is material: changed numbers, names, negations or headline, or new correction language. Material edits raise the story's revision and go back through matching; the alert says UPDATE, links the earlier one and flags any market whose side flips. In the scenario, the CPI release (0.4%) is an edge on the "above 0.3%" market and the same-day correction (0.3%) reverses it, citing the rule that a same-day correction counts. A typo fix is recorded and goes no further.

**Exactly one alert per story, market and revision.** `claim_alert` inserts one row per market under a unique key before Pushover is called, so overlapping polls (n8n doesn't prevent them) can't double-send. Sources are claimed with `FOR UPDATE SKIP LOCKED` for the same reason.

**Broken feeds alert once.** Errors, unparseable bodies and parses that yield nothing all count as failures, because a redesigned page usually returns 200 with markup the reader no longer understands (`src/lib/health.js`). Three in a row degrade the source with one notice; it keeps retrying with backoff and sends one notice when it recovers. Silence longer than four times a source's usual gap also degrades it (`health_tick`).

**Delay is measured hop by hop, and end to end with a canary.** Every alert row stores the item's published time and when it was first seen, matched, priced, sent and accepted by Pushover. Feed timestamps are often rounded or wrong, so a canary feed posts an item at a known instant; its alert goes to a separate Pushover device at priority -2. `docker compose run --rm cli latency` prints median and 90th percentile per source and hop. In production a Pushover desktop client logged the canary's arrival; here the measurement stops at Pushover accepting the message.

**The AI budget is enforced, not just reported.** Every model call writes its tokens and cost to `ai_calls`, priced from `settings.model_prices`. The health workflow warns once per threshold (50, 80, 100%) per month and budget. At 100% the poller stops calling the model and sends keyword-only alerts, clearly marked, until the budget in the Sheet is raised. A model call that still fails after three tries falls back the same way, so the news still arrives.

**New markets and new sources arrive on their own, but sources earn their place.** Market sync lists each watched series' open markets every 10 minutes and sends a digest naming any series nothing covers. Source discovery asks the model for up to three feeds per uncovered series (at most `discovery_max_per_day`, and not past the budget), fetches each once, and starts a trial only if it parses, has items from the last 24 hours and carries an on-topic item. The health workflow activates it only if the poller fetched it cleanly until the trial ended, starting it at a 5-minute interval. A discovered source never counts as a settlement source until a person adds the series to its row in the Sheet.

**For n8n Cloud.** Cloud plans count each workflow run as one execution, and Pro includes 10,000 a month, so a separate run every 15 seconds won't fit. On Cloud the poller would start every 10 minutes and loop inside the run with a Wait node, about 4,500 executions a month. The Code nodes need nothing beyond plain JavaScript; Postgres can be any hosted Postgres.

## Running it

```bash
docker compose up --build -d --wait      # n8n on http://localhost:5682 (owner@alerts.example.com / Alerts-demo-1)
docker compose run --rm cli reset        # clean world: Sheet and markets loaded, feed backlog absorbed
docker compose run --rm cli step 1       # publish the first part of the scripted timeline
docker compose run --rm cli poll         # poll every source now and wait for alerts to settle
docker compose run --rm cli alerts       # what reached Pushover
docker compose run --rm cli step 2       # a correction, a typo fix, two feeds break, a climate report
docker compose run --rm cli poll 3
docker compose run --rm cli health       # feed-down notices, budget warnings
docker compose run --rm cli canary
docker compose run --rm cli latency      # delay by source and hop
docker compose run --rm cli set edge_min_contracts 50   # edit a setting in the Sheet and sync it
```

Host ports default to 5652 (Postgres), 5682 (n8n) and 8370 to 8374 (newsroom, Kalshi, model, Pushover and Sheets stand-ins); each can be overridden, see `.env.example`. The workflows also run on their own schedules, so leaving the stack up keeps polling.

To run against real services, set `LLM_BASE_URL=https://api.anthropic.com` and `ANTHROPIC_API_KEY`, `KALSHI_BASE_URL=https://external-api.kalshi.com/trade-api/v2` (public market data, no key), and the Pushover token and user key, then point the Sources tab at real feeds. For Google Sheets, swap the credential on the two Sheets nodes for n8n's Google Sheets OAuth2 credential and set `SHEETS_BASE_URL=https://sheets.googleapis.com`.

## Tests

```bash
npm ci
npm run lint
npm run check:workflows                        # workflows/*.json match their sources
TEST_DATABASE_URL=postgresql://... npm test    # unit tests and the SQL functions against Postgres
npm run test:e2e                               # the whole scenario inside n8n, against the running stack
bash scripts/smoke.sh                          # every command block in this README, then the e2e suite
```

The unit tests cover the libraries, the stand-in services, the synthetic world's consistency (every quoted clause really is in its market's rules) and the workflow files' structure, including a check that no workflow sends anything but GET requests to Kalshi. A pipeline test runs the poller's Code nodes in order outside n8n. The database tests run each SQL function against a real Postgres. The end-to-end suite plays the timeline in n8n and checks what reached Pushover: one alert per story, the CPI edge and its reversal, the ignored typo fix, one notice per broken feed and per recovery, the new-market digest, discovery's one trial and two rejections, the rate-decision edges, the canary, the model-outage and budget fallbacks, the error workflow, and no double-sends. CI runs all of it, with the end-to-end suite inside the Compose stack.

## Layout

```
workflows/               the n8n workflows (generated; import these)
scripts/build-workflows.mjs   workflow definitions and the Code-node bundler
src/code-nodes/          one module per Code node
src/lib/                 feeds, normalization, simhash, changes, shortlist, prompt, checks, pricing, edge, alerts, health, budget, discovery
db/migrations/           schema and the SQL functions the workflows call
n8n/                     credential template and the import-and-publish bootstrap
services/                newsroom, Kalshi, model, Pushover and Sheets stand-ins
world/                   the synthetic feeds, markets, timeline, Sheet and model judgments
scripts/                 migrate, scenario driver, cli, smoke
tests/                   unit, database and end-to-end suites
```

## What is deliberately left out

- Trading. There is no Kalshi API key in the system and no order endpoint is called; the workflow test enforces it.
- Real feeds, real markets and a real model in CI. The stand-ins keep CI free and deterministic; the model stand-in answers from `world/judgments.json`, so match quality here says nothing about a real model's. Live model calls, the live Kalshi API and live Pushover delivery were not exercised by this repo's tests.
- The n8n Cloud variant of the poller (a looping run with a Wait node). It is described above but not included or tested here.
- X/Twitter and paid newswires, which the production engine didn't use either.
- Phone-side arrival timing. The canary measurement stops at Pushover accepting the message.

MIT, Alex Kurinets.
