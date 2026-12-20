-- Step 5b of docs/SUPABASE_PLAN.md, decision D7: pg_cron deletes expired conversations every 15 minutes.
-- In its own migration because pg_cron exists only on the Supabase project: the PGlite tests apply every migration
-- except the files ending in _cron.sql (lib/__tests__/helpers/supabase-pglite.ts).
-- The job runs as the role that schedules it (postgres, the owner of purge_expired_threads). cron.schedule with an
-- existing job name updates that job, so running this again changes nothing.

create extension if not exists pg_cron;

select cron.schedule('agent-state-purge-expired-threads', '*/15 * * * *', $$select agent_state.purge_expired_threads()$$);
