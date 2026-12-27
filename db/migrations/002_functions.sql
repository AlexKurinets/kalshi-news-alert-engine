-- The SQL side of the workflows. Each n8n Postgres node calls one of these with a
-- single jsonb argument, so a poll's writes happen in one statement per step and
-- the logic is testable against a real database without n8n.

-- Claims the sources whose interval has come due and pushes their next check out
-- by one interval. FOR UPDATE SKIP LOCKED means two overlapping polls never fetch
-- the same source.
create or replace function claim_due_sources(p_force boolean, p_limit integer default 50)
returns table (id text, name text, feed_url text, kind text, status text, interval_s integer, etag text,
               last_modified text, last_body_hash text, consecutive_failures integer, settles_series text[],
               category text)
language sql as $$
  with due as (
    select s.id from sources s
    where s.status in ('active', 'degraded', 'trial') and (p_force or s.next_check_at <= now())
    order by s.next_check_at
    for update skip locked
    limit p_limit
  )
  update sources s
     set next_check_at = now() + make_interval(secs => s.interval_s), last_checked_at = now()
    from due
   where s.id = due.id
  returning s.id, s.name, s.feed_url, s.kind, s.status, s.interval_s, s.etag, s.last_modified, s.last_body_hash,
            s.consecutive_failures, s.settles_series, s.category;
$$;

create or replace function story_json(i items, s sources) returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'item_id', i.id, 'cluster_id', i.cluster_id, 'is_lead', i.is_lead, 'item_revision', i.revision,
    'title', i.title, 'body', i.body, 'url', i.url, 'published_at', i.published_at,
    'first_seen_at', i.first_seen_at, 'seen_at', coalesce(i.updated_at, i.first_seen_at),
    'norm_hash', i.norm_hash, 'status', i.status,
    'source_id', s.id, 'source_name', s.name, 'source_kind', s.kind, 'settles_series', to_jsonb(s.settles_series));
$$;

-- Writes one poll's fetch results: source validators and health, the fetch log,
-- new items (clustered by simhash), and changed items (old text kept in
-- item_revisions). Returns the new and changed items for the next step.
create or replace function ingest_batch(p jsonb) returns jsonb language plpgsql as $$
declare
  r         jsonb;
  it        jsonb;
  src       sources%rowtype;
  ex        items%rowtype;
  ins       items%rowtype;
  v_window  interval := make_interval(hours => coalesce((p -> 'settings' ->> 'cluster_window_hours')::int, 6));
  v_maxdist int := coalesce((p -> 'settings' ->> 'simhash_max_distance')::int, 6);
  v_maxage  interval := make_interval(mins => coalesce((p -> 'settings' ->> 'max_item_age_minutes')::int, 120));
  v_cluster bigint;
  v_sim     bigint;
  v_new     int;
  v_failed  boolean;
  v_rev     int;
  new_items jsonb := '[]';
  changed   jsonb := '[]';
  events    jsonb := '[]';
begin
  for r in select * from jsonb_array_elements(coalesce(p -> 'results', '[]')) loop
    select * into src from sources where id = r ->> 'source_id' for update;
    if not found then continue; end if;
    v_failed := coalesce((r -> 'health' ->> 'failed')::boolean, false);
    v_new := 0;

    for it in select * from jsonb_array_elements(coalesce(r -> 'items', '[]')) loop
      v_sim := (it ->> 'simhash')::bigint;
      select * into ex from items where source_id = src.id and guid_key = it ->> 'guid_key';
      if not found then
        v_new := v_new + 1;
        v_cluster := null;
        -- A first poll returns the feed's backlog, and some feeds resurface old
        -- items. Anything published before the age limit is stored and left alone.
        if (it ->> 'published_at')::timestamptz < now() - v_maxage then
          insert into items (source_id, guid_key, url, title, body, published_at, content_hash, norm_hash, simhash, status)
          values (src.id, it ->> 'guid_key', it ->> 'url', it ->> 'title', coalesce(it ->> 'body', ''),
                  (it ->> 'published_at')::timestamptz, it ->> 'content_hash', it ->> 'norm_hash', v_sim, 'stale');
          continue;
        end if;
        if src.status = 'trial' then
          insert into items (source_id, guid_key, url, title, body, published_at, content_hash, norm_hash, simhash, status)
          values (src.id, it ->> 'guid_key', it ->> 'url', it ->> 'title', coalesce(it ->> 'body', ''),
                  (it ->> 'published_at')::timestamptz, it ->> 'content_hash', it ->> 'norm_hash', v_sim, 'trial');
          continue;
        end if;
        if src.kind <> 'canary' then
          select c.id into v_cluster from clusters c
           where c.created_at > now() - v_window
             and bit_count((c.simhash # v_sim)::bit(64)) <= v_maxdist
           order by bit_count((c.simhash # v_sim)::bit(64)), c.id
           limit 1;
        end if;
        if v_cluster is null then
          insert into clusters (simhash) values (v_sim) returning id into v_cluster;
          insert into items (source_id, guid_key, url, title, body, published_at, content_hash, norm_hash, simhash,
                             cluster_id, is_lead, status)
          values (src.id, it ->> 'guid_key', it ->> 'url', it ->> 'title', coalesce(it ->> 'body', ''),
                  (it ->> 'published_at')::timestamptz, it ->> 'content_hash', it ->> 'norm_hash', v_sim,
                  v_cluster, true, 'new')
          returning * into ins;
          update clusters set lead_item_id = ins.id where id = v_cluster;
          new_items := new_items || (story_json(ins, src) || jsonb_build_object('cluster_revision', 1));
        else
          insert into items (source_id, guid_key, url, title, body, published_at, content_hash, norm_hash, simhash,
                             cluster_id, is_lead, status)
          values (src.id, it ->> 'guid_key', it ->> 'url', it ->> 'title', coalesce(it ->> 'body', ''),
                  (it ->> 'published_at')::timestamptz, it ->> 'content_hash', it ->> 'norm_hash', v_sim,
                  v_cluster, false, 'clustered')
          returning * into ins;
          update clusters set last_item_at = now() where id = v_cluster;
          new_items := new_items || story_json(ins, src);
        end if;
      elsif ex.norm_hash = it ->> 'norm_hash' then
        -- Same words: a tracking parameter or whitespace changed at most.
        if ex.content_hash <> it ->> 'content_hash' then
          update items set content_hash = it ->> 'content_hash', url = it ->> 'url' where id = ex.id;
        end if;
      else
        insert into item_revisions (item_id, revision, title, body) values (ex.id, ex.revision, ex.title, ex.body);
        update items
           set title = it ->> 'title', body = coalesce(it ->> 'body', ''), url = it ->> 'url',
               content_hash = it ->> 'content_hash', norm_hash = it ->> 'norm_hash', simhash = v_sim,
               revision = revision + 1, updated_at = now()
         where id = ex.id
        returning * into ins;
        select c.revision into v_rev from clusters c where c.id = ins.cluster_id;
        changed := changed || (story_json(ins, src) || jsonb_build_object(
          'cluster_revision', coalesce(v_rev, 1), 'old_title', ex.title, 'old_body', ex.body, 'old_status', ex.status));
      end if;
    end loop;

    update sources
       set etag                 = case when r ->> 'outcome' = 'ok' then r ->> 'etag' else etag end,
           last_modified        = case when r ->> 'outcome' = 'ok' then r ->> 'last_modified' else last_modified end,
           last_body_hash       = case when r ->> 'outcome' = 'ok' then r ->> 'body_hash' else last_body_hash end,
           consecutive_failures = coalesce((r -> 'health' ->> 'failures')::int, 0),
           status               = case when status in ('paused', 'retired') then status
                                       else coalesce(r -> 'health' ->> 'status', status) end,
           last_outcome         = r ->> 'outcome',
           last_error           = case when v_failed then r ->> 'detail' else null end,
           last_ok_at           = case when v_failed then last_ok_at else now() end,
           next_check_at        = now() + make_interval(secs => coalesce((r -> 'health' ->> 'next_check_s')::int, interval_s)),
           last_new_item_at     = case when v_new > 0 then now() else last_new_item_at end,
           updated_at           = now()
     where id = src.id;

    insert into fetches (source_id, outcome, http_status, items, new_items, detail)
    values (src.id, r ->> 'outcome', (r ->> 'http_status')::int, jsonb_array_length(coalesce(r -> 'items', '[]')),
            v_new, r ->> 'detail');

    if r -> 'health' ->> 'event' is not null then
      insert into health_events (source_id, kind, reason) values (src.id, r -> 'health' ->> 'event', r ->> 'detail');
      events := events || jsonb_build_object('source_id', src.id, 'kind', r -> 'health' ->> 'event', 'reason', r ->> 'detail');
    end if;

    if v_new > 0 then
      update sources set typical_gap_s = (
        select percentile_cont(0.5) within group (order by gap)::int
          from (select extract(epoch from published_at - lag(published_at) over (order by published_at)) as gap
                  from (select published_at from items
                         where source_id = src.id and published_at is not null
                         order by published_at desc limit 20) last20) g
         where gap > 0)
       where id = src.id;
    end if;
  end loop;
  return jsonb_build_object('new_items', new_items, 'changed_items', changed, 'health_events', events);
end $$;

-- Writes what the model step decided: materiality of edits, the budget ledger,
-- cache entries, per-market results and item statuses. Returns the latest alert
-- per (story, market) for the stories involved, so the next step can mark
-- updates and reversals.
create or replace function record_matches(p jsonb) returns jsonb language plpgsql as $$
declare
  v_el  jsonb;
  v_now timestamptz := clock_timestamp();
begin
  for v_el in select * from jsonb_array_elements(coalesce(p -> 'material', '[]')) loop
    update item_revisions
       set material = (v_el ->> 'material')::boolean,
           reasons  = array(select jsonb_array_elements_text(coalesce(v_el -> 'reasons', '[]')))
     where item_id = (v_el ->> 'item_id')::bigint and revision = (v_el ->> 'item_revision')::int - 1;
    if (v_el ->> 'material')::boolean then
      update clusters set revision = greatest(revision, (v_el ->> 'cluster_revision')::int)
       where id = (v_el ->> 'cluster_id')::bigint;
    end if;
  end loop;

  insert into ai_calls (purpose, model, stories, input_tokens, output_tokens, cost_usd, ok, detail)
  select x ->> 'purpose', x ->> 'model', coalesce((x ->> 'stories')::int, 0), coalesce((x ->> 'input_tokens')::int, 0),
         coalesce((x ->> 'output_tokens')::int, 0), coalesce((x ->> 'cost_usd')::numeric, 0),
         coalesce((x ->> 'ok')::boolean, true), x ->> 'detail'
    from jsonb_array_elements(coalesce(p -> 'ledger', '[]')) x;

  insert into ai_cache (cache_key, model, result)
  select x ->> 'cache_key', x ->> 'model', x -> 'result'
    from jsonb_array_elements(coalesce(p -> 'cache_writes', '[]')) x
  on conflict (cache_key) do nothing;

  insert into match_results (item_id, revision, ticker, affected, direction, relevance, quoted_clause, clause_ok,
                             reported_value, reason, from_cache)
  select (x ->> 'item_id')::bigint, (x ->> 'revision')::int, x ->> 'ticker', (x ->> 'affected')::boolean,
         x ->> 'direction', (x ->> 'relevance')::numeric, x ->> 'quoted_clause', (x ->> 'clause_ok')::boolean,
         (x ->> 'reported_value')::numeric, x ->> 'reason', coalesce((x ->> 'from_cache')::boolean, false)
    from jsonb_array_elements(coalesce(p -> 'results', '[]')) x
  on conflict (item_id, revision, ticker) do nothing;

  update items i
     set status = x ->> 'status',
         matched_at = case when x ->> 'status' in ('matched', 'not_affected', 'keyword_only') then v_now else i.matched_at end
    from jsonb_array_elements(coalesce(p -> 'statuses', '[]')) x
   where i.id = (x ->> 'item_id')::bigint;

  return jsonb_build_object('matched_at', v_now, 'prior', coalesce((
    select jsonb_agg(jsonb_build_object('alert_id', a.id, 'cluster_id', a.cluster_id, 'ticker', a.ticker,
                                        'revision', a.revision, 'side', a.side, 'verified', a.verified,
                                        'sent_at', a.sent_at))
      from (select distinct on (cluster_id, ticker) *
              from alerts
             where cluster_id in (select (c ->> 0)::bigint from jsonb_array_elements(coalesce(p -> 'clusters', '[]')) c)
             order by cluster_id, ticker, revision desc) a), '[]'::jsonb));
end $$;

-- Claims one alert per market for a story revision and queues its push. If every
-- market was already alerted at this revision (an overlapping poll got there
-- first), nothing is queued and push_id comes back null.
create or replace function claim_alert(p jsonb) returns jsonb language plpgsql as $$
declare
  v_push    bigint;
  v_id      bigint;
  v_now     timestamptz := clock_timestamp();
  v_claimed jsonb := '[]';
  x         jsonb;
begin
  insert into pushes (kind, cluster_id, revision, title, message, priority, device)
  values (coalesce(p ->> 'kind', 'alert'), (p ->> 'cluster_id')::bigint, (p ->> 'revision')::int, p -> 'push' ->> 'title',
          p -> 'push' ->> 'message', (p -> 'push' ->> 'priority')::int, p -> 'push' ->> 'device')
  returning id into v_push;
  for x in select * from jsonb_array_elements(coalesce(p -> 'rows', '[]')) loop
    v_id := null;
    insert into alerts (cluster_id, item_id, revision, ticker, label, verified, side, ask_ticks, fee_ticks, left_ticks,
                        depth, why, reverses, update_of, published_at, first_seen_at, matched_at, priced_at, sent_at,
                        push_id)
    values ((p ->> 'cluster_id')::bigint, (p ->> 'item_id')::bigint, (p ->> 'revision')::int, x ->> 'ticker',
            x ->> 'label', coalesce((x ->> 'verified')::boolean, false), x ->> 'side', (x ->> 'ask_ticks')::int,
            (x ->> 'fee_ticks')::numeric, (x ->> 'left_ticks')::numeric, (x ->> 'depth')::numeric, x ->> 'why',
            coalesce((x ->> 'reverses')::boolean, false), (x ->> 'update_of')::bigint,
            (p ->> 'published_at')::timestamptz, (p ->> 'first_seen_at')::timestamptz,
            (p ->> 'matched_at')::timestamptz, (p ->> 'priced_at')::timestamptz, v_now, v_push)
    on conflict (cluster_id, ticker, revision) do nothing
    returning id into v_id;
    if v_id is not null then v_claimed := v_claimed || to_jsonb(x ->> 'ticker'); end if;
  end loop;
  if jsonb_array_length(v_claimed) = 0 then
    delete from pushes where id = v_push;
    return jsonb_build_object('push_id', null, 'claimed', v_claimed);
  end if;
  return jsonb_build_object('push_id', v_push, 'claimed', v_claimed, 'push', p -> 'push');
end $$;

create or replace function queue_push(p jsonb) returns bigint language sql as $$
  insert into pushes (kind, title, message, priority, device)
  values (p ->> 'kind', p ->> 'title', p ->> 'message', coalesce((p ->> 'priority')::int, 0), p ->> 'device')
  returning id;
$$;

create or replace function record_push(p jsonb) returns jsonb language sql as $$
  update pushes
     set accepted_at = case when coalesce((p ->> 'ok')::boolean, false) then clock_timestamp() end,
         request_id  = p ->> 'request_id',
         http_status = (p ->> 'http_status')::int,
         remaining   = (p ->> 'remaining')::int,
         error       = p ->> 'error'
   where id = (p ->> 'push_id')::bigint
  returning jsonb_build_object('push_id', id, 'accepted', accepted_at is not null);
$$;

-- Series that have open markets but nothing that could plausibly cover them: no
-- live source names them as its settlement series, none is on trial for them, and
-- no story has bearing on them in the last seven days.
create or replace function coverage_gaps() returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'series_ticker', w.series_ticker, 'category', w.category, 'aliases', to_jsonb(w.aliases),
           'markets', (select jsonb_agg(jsonb_build_object('ticker', m.ticker, 'series_ticker', m.series_ticker,
                                                           'title', m.title, 'yes_sub_title', m.yes_sub_title,
                                                           'terms', m.terms) order by m.ticker)
                         from markets m where m.series_ticker = w.series_ticker and m.status = 'active'))
           order by w.series_ticker), '[]'::jsonb)
    from watchlist w
   where w.active
     and exists (select 1 from markets m where m.series_ticker = w.series_ticker and m.status = 'active')
     and not exists (select 1 from sources s
                      where s.status in ('active', 'degraded', 'trial') and w.series_ticker = any (s.settles_series))
     and not exists (select 1 from sources s where s.status = 'trial' and s.proposed_for = w.series_ticker)
     and not exists (select 1 from match_results r join markets m on m.ticker = r.ticker
                      where m.series_ticker = w.series_ticker and r.affected
                        and r.created_at > now() - interval '7 days');
$$;

-- Upserts the open markets of the synced series and closes the ones that
-- disappeared. Returns the markets seen for the first time and the coverage gaps.
create or replace function sync_markets(p jsonb) returns jsonb language plpgsql as $$
declare
  x       jsonb;
  v_new   jsonb := '[]';
  v_seen  text[] := '{}';
  v_series text[] := array(select jsonb_array_elements_text(coalesce(p -> 'series', '[]')));
begin
  for x in select * from jsonb_array_elements(coalesce(p -> 'markets', '[]')) loop
    if not exists (select 1 from markets where ticker = x ->> 'ticker') then
      v_new := v_new || jsonb_build_object('ticker', x ->> 'ticker', 'series_ticker', x ->> 'series_ticker',
                                           'title', x ->> 'title', 'yes_sub_title', x ->> 'yes_sub_title');
    end if;
    insert into markets (ticker, event_ticker, series_ticker, title, yes_sub_title, status, close_time, rules_primary,
                         rules_secondary, rules_hash, strike_type, floor_strike, cap_strike, custom_strike, terms)
    values (x ->> 'ticker', x ->> 'event_ticker', x ->> 'series_ticker', x ->> 'title', x ->> 'yes_sub_title',
            x ->> 'status', (x ->> 'close_time')::timestamptz, x ->> 'rules_primary', x ->> 'rules_secondary',
            x ->> 'rules_hash', x ->> 'strike_type', (x ->> 'floor_strike')::numeric, (x ->> 'cap_strike')::numeric,
            x -> 'custom_strike', coalesce(x -> 'terms', '{}'))
    on conflict (ticker) do update
       set title = excluded.title, yes_sub_title = excluded.yes_sub_title, status = excluded.status,
           close_time = excluded.close_time, rules_primary = excluded.rules_primary,
           rules_secondary = excluded.rules_secondary, rules_hash = excluded.rules_hash,
           strike_type = excluded.strike_type, floor_strike = excluded.floor_strike, cap_strike = excluded.cap_strike,
           custom_strike = excluded.custom_strike, terms = excluded.terms, last_synced_at = now();
    v_seen := v_seen || (x ->> 'ticker');
  end loop;
  update markets set status = 'closed', last_synced_at = now()
   where series_ticker = any (v_series) and status = 'active' and not (ticker = any (v_seen));
  return jsonb_build_object('new_markets', v_new, 'gaps', coverage_gaps(),
                            'open_markets', (select count(*) from markets where status = 'active'));
end $$;

-- The Sheet is the control panel. Sources and watched series are upserted from it;
-- rows that disappeared are retired. Returns what gets written back to the Sheet.
create or replace function apply_panel(p jsonb) returns jsonb language plpgsql as $$
declare
  x      jsonb;
  ids    text[] := '{}';
  series text[] := '{}';
  k      text;
begin
  for x in select * from jsonb_array_elements(coalesce(p -> 'sources', '[]')) loop
    insert into sources (id, name, feed_url, kind, category, interval_s, settles_series, status, origin)
    values (x ->> 'id', x ->> 'name', x ->> 'feed_url', x ->> 'kind', x ->> 'category', (x ->> 'interval_s')::int,
            array(select jsonb_array_elements_text(coalesce(x -> 'settles_series', '[]'))),
            case when x ->> 'status' = 'paused' then 'paused' else 'active' end, 'sheet')
    on conflict (id) do update
       set name = excluded.name, feed_url = excluded.feed_url, kind = excluded.kind, category = excluded.category,
           interval_s = excluded.interval_s, settles_series = excluded.settles_series, origin = 'sheet',
           status = case when excluded.status = 'paused' then 'paused'
                         when sources.status in ('paused', 'retired', 'trial') then 'active'
                         else sources.status end,
           updated_at = now();
    ids := ids || (x ->> 'id');
  end loop;
  if array_length(ids, 1) > 0 then
    update sources set status = 'retired', updated_at = now()
     where origin = 'sheet' and not (id = any (ids)) and status <> 'retired';
  end if;

  for x in select * from jsonb_array_elements(coalesce(p -> 'watchlist', '[]')) loop
    insert into watchlist (series_ticker, category, aliases, active)
    values (x ->> 'series_ticker', x ->> 'category', array(select jsonb_array_elements_text(coalesce(x -> 'aliases', '[]'))),
            coalesce((x ->> 'active')::boolean, true))
    on conflict (series_ticker) do update
       set category = excluded.category, aliases = excluded.aliases, active = excluded.active;
    series := series || (x ->> 'series_ticker');
  end loop;
  if array_length(series, 1) > 0 then
    update watchlist set active = false where not (series_ticker = any (series));
  end if;

  for k in select jsonb_object_keys(coalesce(p -> 'settings', '{}')) loop
    insert into settings (key, value) values (k, p -> 'settings' -> k)
    on conflict (key) do update set value = excluded.value;
  end loop;

  insert into panel_syncs (sources, watchlist, settings, problems)
  values (array_length(ids, 1), array_length(series, 1), (select count(*) from jsonb_object_keys(coalesce(p -> 'settings', '{}'))),
          array(select jsonb_array_elements_text(coalesce(p -> 'problems', '[]'))));

  return jsonb_build_object(
    'alerts', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'sent_at', a.sent_at, 'ticker', a.ticker, 'label', a.label,
                                          'side', a.side, 'ask_ticks', a.ask_ticks, 'depth', a.depth, 'why', a.why,
                                          'revision', a.revision, 'reverses', a.reverses, 'title', i.title,
                                          'source', s.name, 'url', i.url) order by a.id desc)
        from (select * from alerts order by id desc limit 200) a
        join items i on i.id = a.item_id join sources s on s.id = i.source_id), '[]'::jsonb),
    'health', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'status', s.status, 'last_outcome', s.last_outcome,
                                          'failures', s.consecutive_failures, 'last_ok_at', s.last_ok_at,
                                          'last_error', s.last_error, 'interval_s', s.interval_s) order by s.id)
        from sources s where s.status <> 'retired' or s.origin = 'discovery'), '[]'::jsonb),
    'discovered', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'feed_url', s.feed_url, 'status', s.status,
                                          'proposed_for', s.proposed_for, 'added_at', s.added_at) order by s.added_at)
        from sources s where s.origin = 'discovery'), '[]'::jsonb));
end $$;

-- Once a minute: silent sources, trials that have run their course, unsent
-- health notices, and budget thresholds crossed this month.
create or replace function health_tick(p jsonb) returns jsonb language plpgsql as $$
declare
  v_mult   numeric := coalesce((p ->> 'silence_multiple')::numeric, 4);
  v_floor  int := coalesce((p ->> 'silence_floor_minutes')::int, 30) * 60;
  v_budget numeric := coalesce((p ->> 'budget_monthly_usd')::numeric, 0);
  v_month  text := to_char(now() at time zone 'UTC', 'YYYY-MM');
  v_spend  numeric;
  t        int;
  events   jsonb := '[]';
  budget   jsonb := '[]';
  x        record;
begin
  with u as (
    update sources s set status = 'degraded', updated_at = now()
     where s.status = 'active' and s.kind <> 'canary' and s.typical_gap_s is not null
       and s.last_new_item_at < now() - make_interval(secs => greatest(s.typical_gap_s * v_mult, v_floor))
    returning s.id, s.typical_gap_s, s.last_new_item_at)
  insert into health_events (source_id, kind, reason)
  select id, 'degraded', format('no new items since %s (usual gap %s min)',
                                to_char(last_new_item_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI'), round(typical_gap_s / 60.0))
    from u;

  with done as (
    update sources s
       set status = case when s.consecutive_failures = 0
                          and exists (select 1 from fetches f where f.source_id = s.id and f.outcome = 'ok')
                         then 'active' else 'retired' end,
           interval_s = greatest(s.interval_s, 300),
           updated_at = now()
     where s.status = 'trial' and s.trial_until <= now()
    returning s.id, s.status)
  insert into health_events (source_id, kind, reason)
  select id, case when status = 'active' then 'activated' else 'trial_failed' end,
         case when status = 'active' then 'trial passed: fetched and parsed cleanly; checked every 5 minutes to start'
              else 'trial failed: errors or no clean fetch during the trial' end
    from done;

  for x in
    with c as (update health_events set notified_at = now() where notified_at is null
               returning id, source_id, kind, reason, at)
    select c.*, s.name, s.status, s.proposed_for from c join sources s on s.id = c.source_id order by c.id
  loop
    events := events || jsonb_build_object('id', x.id, 'source_id', x.source_id, 'name', x.name, 'kind', x.kind,
                                           'reason', x.reason, 'at', x.at, 'proposed_for', x.proposed_for);
  end loop;

  select coalesce(sum(cost_usd), 0) into v_spend from ai_calls where called_at >= date_trunc('month', now());
  for t in select (jsonb_array_elements_text(coalesce(p -> 'warn_thresholds', '[50, 80, 100]')))::int loop
    if v_budget > 0 and v_spend >= v_budget * t / 100.0 then
      insert into budget_notices (month, threshold, spend_usd, budget_usd) values (v_month, t, v_spend, v_budget)
      on conflict do nothing;
      if found then
        budget := budget || jsonb_build_object('threshold', t, 'spend', v_spend, 'budget', v_budget);
      end if;
    end if;
  end loop;

  return jsonb_build_object('events', events, 'budget', budget, 'spend', v_spend, 'budget_usd', v_budget);
end $$;

create or replace function discovery_plan() returns jsonb language sql stable as $$
  select jsonb_build_object(
    'gaps', coverage_gaps(),
    'checked_today', (select count(*) from discovery_log where at >= date_trunc('day', now())),
    'known_urls', coalesce((select jsonb_agg(feed_url) from sources), '[]'::jsonb),
    'tried_urls', coalesce((select jsonb_agg(url) from discovery_log), '[]'::jsonb),
    'spend', (select coalesce(sum(cost_usd), 0) from ai_calls where called_at >= date_trunc('month', now())));
$$;

create or replace function record_discovery(p jsonb) returns jsonb language plpgsql as $$
declare
  v_el jsonb;
  n    int := 0;
begin
  insert into ai_calls (purpose, model, stories, input_tokens, output_tokens, cost_usd, ok, detail)
  select x ->> 'purpose', x ->> 'model', 0, coalesce((x ->> 'input_tokens')::int, 0),
         coalesce((x ->> 'output_tokens')::int, 0), coalesce((x ->> 'cost_usd')::numeric, 0),
         coalesce((x ->> 'ok')::boolean, true), x ->> 'detail'
    from jsonb_array_elements(coalesce(p -> 'ledger', '[]')) x;
  for v_el in select * from jsonb_array_elements(coalesce(p -> 'candidates', '[]')) loop
    insert into discovery_log (series_ticker, url, verdict, reasons, source_id)
    values (v_el ->> 'series_ticker', v_el ->> 'url', v_el ->> 'verdict',
            array(select jsonb_array_elements_text(coalesce(v_el -> 'reasons', '[]'))), v_el ->> 'source_id');
    if v_el ->> 'verdict' = 'trial' then
      insert into sources (id, name, feed_url, kind, category, interval_s, settles_series, status, origin,
                           trial_until, proposed_for, next_check_at)
      values (v_el ->> 'source_id', v_el ->> 'name', v_el ->> 'url', 'news', v_el ->> 'category', 60, '{}', 'trial', 'discovery',
              now() + make_interval(secs => ((v_el ->> 'trial_hours')::numeric * 3600)::int), v_el ->> 'series_ticker', now())
      on conflict (id) do nothing;
      n := n + 1;
    end if;
  end loop;
  return jsonb_build_object('trials', n);
end $$;
