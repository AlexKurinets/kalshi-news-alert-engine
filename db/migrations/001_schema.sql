-- Engine state. n8n keeps its own tables in the "n8n" database; everything the
-- workflows decide on lives here, in "alerts".

create table if not exists settings (
  key   text primary key,
  value jsonb not null
);

create table if not exists sources (
  id                   text primary key,
  name                 text not null,
  feed_url             text not null,
  kind                 text not null default 'news' check (kind in ('official', 'news', 'canary')),
  category             text,
  interval_s           integer not null default 60 check (interval_s >= 15),
  settles_series       text[] not null default '{}',
  status               text not null default 'active'
                         check (status in ('active', 'paused', 'degraded', 'trial', 'retired')),
  origin               text not null default 'sheet' check (origin in ('sheet', 'discovery')),
  etag                 text,
  last_modified        text,
  last_body_hash       text,
  consecutive_failures integer not null default 0,
  last_outcome         text,
  last_error           text,
  last_checked_at      timestamptz,
  last_ok_at           timestamptz,
  next_check_at        timestamptz not null default now(),
  last_new_item_at     timestamptz,
  typical_gap_s        integer,
  trial_until          timestamptz,
  proposed_for         text,
  added_at             timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table if not exists fetches (
  id          bigserial primary key,
  source_id   text not null references sources (id),
  at          timestamptz not null default now(),
  outcome     text not null,
  http_status integer,
  items       integer not null default 0,
  new_items   integer not null default 0,
  detail      text
);
create index if not exists fetches_source_at on fetches (source_id, at desc);

create table if not exists watchlist (
  series_ticker text primary key,
  category      text,
  aliases       text[] not null default '{}',
  active        boolean not null default true
);

create table if not exists markets (
  ticker          text primary key,
  event_ticker    text,
  series_ticker   text not null,
  title           text,
  yes_sub_title   text,
  status          text,
  close_time      timestamptz,
  rules_primary   text,
  rules_secondary text,
  rules_hash      text,
  strike_type     text,
  floor_strike    numeric,
  cap_strike      numeric,
  custom_strike   jsonb,
  terms           jsonb not null default '{}',
  first_seen_at   timestamptz not null default now(),
  last_synced_at  timestamptz not null default now()
);
create index if not exists markets_series on markets (series_ticker);

-- One row per story. Items from different outlets whose simhashes are close join
-- the same cluster; the first item is the lead and is the only one the model sees.
-- revision goes up each time any item in the cluster changes materially.
create table if not exists clusters (
  id           bigserial primary key,
  simhash      bigint not null,
  lead_item_id bigint,
  revision     integer not null default 1,
  created_at   timestamptz not null default now(),
  last_item_at timestamptz not null default now()
);
create index if not exists clusters_created on clusters (created_at);

create table if not exists items (
  id            bigserial primary key,
  source_id     text not null references sources (id),
  guid_key      text not null,
  url           text,
  title         text not null,
  body          text not null default '',
  published_at  timestamptz,
  first_seen_at timestamptz not null default now(),
  updated_at    timestamptz,
  content_hash  text not null,
  norm_hash     text not null,
  simhash       bigint not null,
  cluster_id    bigint references clusters (id),
  is_lead       boolean not null default false,
  revision      integer not null default 1,
  -- new | clustered | stale | trial | unmatched | not_affected | matched | keyword_only
  status        text not null default 'new',
  matched_at    timestamptz,
  unique (source_id, guid_key)
);
create index if not exists items_cluster on items (cluster_id);

create table if not exists item_revisions (
  id          bigserial primary key,
  item_id     bigint not null references items (id),
  revision    integer not null,
  title       text,
  body        text,
  replaced_at timestamptz not null default now(),
  material    boolean,
  reasons     text[]
);

create table if not exists ai_cache (
  cache_key  text primary key,
  model      text not null,
  result     jsonb not null,
  created_at timestamptz not null default now()
);

-- The budget ledger: one row per model call, priced from settings.model_prices.
create table if not exists ai_calls (
  id            bigserial primary key,
  called_at     timestamptz not null default now(),
  purpose       text not null,
  model         text not null,
  stories       integer not null default 0,
  input_tokens  integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd      numeric(12, 6) not null default 0,
  ok            boolean not null default true,
  detail        text
);

create table if not exists match_results (
  id             bigserial primary key,
  item_id        bigint not null references items (id),
  revision       integer not null,
  ticker         text not null,
  affected       boolean,
  direction      text,
  relevance      numeric,
  quoted_clause  text,
  clause_ok      boolean,
  reported_value numeric,
  reason         text,
  from_cache     boolean not null default false,
  created_at     timestamptz not null default now(),
  unique (item_id, revision, ticker)
);

create table if not exists pushes (
  id           bigserial primary key,
  kind         text not null,
  cluster_id   bigint,
  revision     integer,
  title        text,
  message      text,
  priority     integer,
  device       text,
  requested_at timestamptz not null default now(),
  accepted_at  timestamptz,
  request_id   text,
  http_status  integer,
  remaining    integer,
  error        text
);

-- One row per story, market and revision. The unique key is what stops a second
-- alert for the same story and market, even if two polls overlap.
create table if not exists alerts (
  id            bigserial primary key,
  cluster_id    bigint not null references clusters (id),
  item_id       bigint not null references items (id),
  revision      integer not null,
  ticker        text not null,
  label         text not null,
  verified      boolean not null default false,
  side          text,
  ask_ticks     integer,
  fee_ticks     numeric,
  left_ticks    numeric,
  depth         numeric,
  why           text,
  reverses      boolean not null default false,
  update_of     bigint references alerts (id),
  published_at  timestamptz,
  first_seen_at timestamptz,
  matched_at    timestamptz,
  priced_at     timestamptz,
  sent_at       timestamptz,
  push_id       bigint references pushes (id),
  created_at    timestamptz not null default now(),
  unique (cluster_id, ticker, revision)
);

create table if not exists health_events (
  id          bigserial primary key,
  source_id   text not null references sources (id),
  kind        text not null,
  reason      text,
  at          timestamptz not null default now(),
  notified_at timestamptz
);

create table if not exists budget_notices (
  month       text not null,
  threshold   integer not null,
  spend_usd   numeric,
  budget_usd  numeric not null,
  notified_at timestamptz not null default now(),
  -- keyed on the budget too, so raising it mid-month re-arms the warnings
  primary key (month, budget_usd, threshold)
);

create table if not exists discovery_log (
  id            bigserial primary key,
  at            timestamptz not null default now(),
  series_ticker text,
  url           text,
  verdict       text not null,
  reasons       text[] not null default '{}',
  source_id     text
);

create table if not exists panel_syncs (
  id       bigserial primary key,
  at       timestamptz not null default now(),
  sources  integer,
  watchlist integer,
  settings integer,
  problems text[] not null default '{}'
);

create table if not exists workflow_errors (
  id           bigserial primary key,
  at           timestamptz not null default now(),
  workflow     text,
  node         text,
  message      text,
  execution_id text
);
