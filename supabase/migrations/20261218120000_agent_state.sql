-- Step 5b of docs/SUPABASE_PLAN.md: conversation state. The LangGraph checkpointer's tables, a threads table that gives
-- every conversation an expiry (decision D2: 24 hours after the last message), and the functions that expire and delete
-- threads (decision D7: before every turn, an app-side sweep, and pg_cron in 20261218120100_agent_state_cron.sql).
-- Applied with `npx supabase db push`; never edited in the dashboard. Tested in PGlite (lib/__tests__/sql-agent-state.test.ts).
--
-- Access: career_app reads and writes the three checkpointer tables directly (the checkpointer's own SQL) and reaches
-- the threads table only through the three functions below. Nothing for anon, authenticated or service_role.

grant usage on schema agent_state to career_app;

-- The checkpointer's tables: the five statements of @langchain/langgraph-checkpoint-postgres 1.0.6
-- (dist/migrations.js, getMigrations), copied verbatim with the schema agent_state. The app never calls the package's
-- setup() (career_app has no CREATE); checkpoint_migrations records the five as applied, so setup() would do nothing.
-- A package upgrade means diffing its migration list against these and writing a new migration.
CREATE TABLE IF NOT EXISTS "agent_state".checkpoint_migrations (
    v INTEGER PRIMARY KEY
  );
CREATE TABLE IF NOT EXISTS "agent_state".checkpoints (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL DEFAULT '',
    checkpoint_id TEXT NOT NULL,
    parent_checkpoint_id TEXT,
    type TEXT,
    checkpoint JSONB NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
  );
CREATE TABLE IF NOT EXISTS "agent_state".checkpoint_blobs (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL,
    version TEXT NOT NULL,
    type TEXT NOT NULL,
    blob BYTEA,
    PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
  );
CREATE TABLE IF NOT EXISTS "agent_state".checkpoint_writes (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL DEFAULT '',
    checkpoint_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    channel TEXT NOT NULL,
    type TEXT,
    blob BYTEA NOT NULL,
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
  );
ALTER TABLE "agent_state".checkpoint_blobs ALTER COLUMN blob DROP not null;

insert into agent_state.checkpoint_migrations (v) values (0), (1), (2), (3), (4);

-- One row per conversation. thread_id is the random UUID the browser makes; it is text because the checkpointer's
-- thread_id columns are text and reference it below. Only timestamps: nothing about the user or the conversation.
create table agent_state.threads (
  thread_id text primary key check (thread_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index threads_expires_at on agent_state.threads (expires_at);

-- Every checkpointer row belongs to a thread row and goes with it: deleting a thread (reset, expiry, sweep) removes all
-- of its state in the same statement, and no state can be written for a thread that has no expiry (begin_turn first).
alter table agent_state.checkpoints
  add constraint checkpoints_thread_fk foreign key (thread_id) references agent_state.threads (thread_id) on delete cascade;
alter table agent_state.checkpoint_blobs
  add constraint checkpoint_blobs_thread_fk foreign key (thread_id) references agent_state.threads (thread_id) on delete cascade;
alter table agent_state.checkpoint_writes
  add constraint checkpoint_writes_thread_fk foreign key (thread_id) references agent_state.threads (thread_id) on delete cascade;

alter table agent_state.checkpoint_migrations enable row level security;
alter table agent_state.checkpoints enable row level security;
alter table agent_state.checkpoint_blobs enable row level security;
alter table agent_state.checkpoint_writes enable row level security;
alter table agent_state.threads enable row level security;

-- What the checkpointer's SQL needs (getTuple and list read; put upserts checkpoints and blobs; putWrites upserts
-- writes). No delete: threads are deleted through delete_thread, and the foreign keys take the state with them.
-- checkpoint_migrations and threads: no policy and no grant for career_app.
create policy career_app_rw on agent_state.checkpoints for all to career_app using (true) with check (true);
create policy career_app_rw on agent_state.checkpoint_blobs for all to career_app using (true) with check (true);
create policy career_app_rw on agent_state.checkpoint_writes for all to career_app using (true) with check (true);

revoke all on agent_state.checkpoint_migrations, agent_state.checkpoints, agent_state.checkpoint_blobs,
  agent_state.checkpoint_writes, agent_state.threads from public, anon, authenticated, service_role;
grant select, insert, update on agent_state.checkpoints, agent_state.checkpoint_writes to career_app;
grant select, insert on agent_state.checkpoint_blobs to career_app;

-- Before every turn: a thread whose expiry has passed is deleted first, so it is never continued; then the thread gets
-- a new expiry 24 hours from now (decision D2). Returns true if an expired thread was deleted.
create function agent_state.begin_turn(p_thread_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_expired boolean;
begin
  delete from agent_state.threads where thread_id = p_thread_id and expires_at <= now();
  v_expired := found;
  insert into agent_state.threads (thread_id, expires_at)
  values (p_thread_id, now() + interval '24 hours')
  on conflict (thread_id) do update set last_active_at = now(), expires_at = excluded.expires_at;
  return v_expired;
end
$$;

-- "New conversation": the thread and, through the foreign keys, all of its state.
create function agent_state.delete_thread(p_thread_id text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from agent_state.threads where thread_id = p_thread_id
$$;

-- Deletes every expired thread with all of its state, in one statement. Called by pg_cron every 15 minutes and by the
-- app at most every 15 minutes per instance. Deletes by expires_at, so after a paused project is restored the first
-- run removes everything that expired meanwhile. Returns the number of threads deleted.
create function agent_state.purge_expired_threads()
returns integer
language sql
security definer
set search_path = ''
as $$
  with deleted as (delete from agent_state.threads where expires_at <= now() returning 1)
  select count(*)::int from deleted
$$;

revoke execute on function agent_state.begin_turn(text) from public, anon, authenticated, service_role;
revoke execute on function agent_state.delete_thread(text) from public, anon, authenticated, service_role;
revoke execute on function agent_state.purge_expired_threads() from public, anon, authenticated, service_role;
grant execute on function agent_state.begin_turn(text) to career_app;
grant execute on function agent_state.delete_thread(text) to career_app;
grant execute on function agent_state.purge_expired_threads() to career_app;
