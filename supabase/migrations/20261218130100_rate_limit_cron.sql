-- Step 6 of docs/SUPABASE_PLAN.md: pg_cron deletes rate-limit hits older than an hour every 15 minutes.
-- Its own job rather than part of agent_state.purge_expired_threads: that function is applied already, career_app may
-- execute it (the app-side sweep), and the rate-limit table is no business of either.
-- In its own migration because pg_cron exists only on the Supabase project: the PGlite tests apply every migration
-- except the files ending in _cron.sql (lib/__tests__/helpers/supabase-pglite.ts).
-- The job runs as the role that schedules it (postgres, the owner of app.rate_limit_hits). cron.schedule with an
-- existing job name updates that job, so running this again changes nothing.

create extension if not exists pg_cron;

select cron.schedule('app-purge-old-rate-limit-hits', '*/15 * * * *', $$select app.purge_old_rate_limit_hits()$$);
