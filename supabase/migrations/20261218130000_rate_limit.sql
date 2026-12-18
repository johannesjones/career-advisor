-- Step 6 of docs/SUPABASE_PLAN.md: the rate limit (section "app.rate_limit_hits", annexes A4 and A5). A sliding log per
-- client, shared by every server instance and kept across restarts. Applied with `npx supabase db push`; never edited
-- in the dashboard. Tested in PGlite (lib/__tests__/sql-rate-limit.test.ts).
--
-- Access: career_app may only execute app.check_rate_limit; it has no privilege on the table. The cleanup function is
-- run by pg_cron as postgres (20261218130100_rate_limit_cron.sql). Nothing for anon, authenticated or service_role.

grant usage on schema app to career_app;

-- One row per allowed request. key_hash is the HMAC-SHA256 of the client's IP address with the server's
-- RATE_LIMIT_SECRET, in hex (lib/api/rate-limit.ts). The check constraint makes it impossible to store an IP address
-- or any other plain value here, even by mistake.
create table app.rate_limit_hits (
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  hit_at timestamptz not null default clock_timestamp()
);

create index rate_limit_hits_key_hash_hit_at on app.rate_limit_hits (key_hash, hit_at);

alter table app.rate_limit_hits enable row level security;
-- No policy: only the owner (postgres, through the two functions below) reads or writes the table.
revoke all on app.rate_limit_hits from public, anon, authenticated, service_role, career_app;

-- The limit for one client: allowed if fewer than p_limit requests were allowed within the last p_window, and then the
-- request is recorded; refused otherwise, with the seconds until the oldest recorded request leaves the window (at
-- least 1). The same rule as the in-memory limiter it replaces (lib/api/rate-limit.ts, createRateLimiter).
-- The advisory lock on the key serialises the requests of one client until the end of the calling transaction, so two
-- parallel requests cannot both see the last free slot. The time is read after the lock is held.
create function app.check_rate_limit(p_key_hash text, p_limit integer, p_window interval)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_count integer;
  v_oldest timestamptz;
begin
  -- The messages name no value: they can reach the server log.
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'check_rate_limit: the key must be a hex HMAC-SHA256' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'check_rate_limit: the limit must be between 1 and 1000' using errcode = '22023';
  end if;
  if p_window is null or p_window <= interval '0' or p_window > interval '1 hour' then
    raise exception 'check_rate_limit: the window must be longer than 0 and at most 1 hour' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_key_hash, 0));
  v_now := clock_timestamp();

  delete from app.rate_limit_hits where key_hash = p_key_hash and hit_at <= v_now - p_window;
  select count(*)::integer, min(hit_at) into v_count, v_oldest from app.rate_limit_hits where key_hash = p_key_hash;

  if v_count >= p_limit then
    return query select false, greatest(1, ceil(extract(epoch from (v_oldest + p_window - v_now))))::integer;
    return;
  end if;

  insert into app.rate_limit_hits (key_hash, hit_at) values (p_key_hash, v_now);
  return query select true, 0;
end
$$;

-- Deletes every hit older than an hour, also those of clients that never came back (check_rate_limit only deletes the
-- old hits of the key it checks). The window is at most an hour, so no deleted hit still counts. Run by pg_cron as
-- postgres, the table owner, so it needs no security definer. Returns the number of rows deleted.
create function app.purge_old_rate_limit_hits()
returns integer
language sql
set search_path = ''
as $$
  with deleted as (delete from app.rate_limit_hits where hit_at < now() - interval '1 hour' returning 1)
  select count(*)::int from deleted
$$;

revoke execute on function app.check_rate_limit(text, integer, interval) from public, anon, authenticated, service_role;
revoke execute on function app.purge_old_rate_limit_hits() from public, anon, authenticated, service_role;
grant execute on function app.check_rate_limit(text, integer, interval) to career_app;
