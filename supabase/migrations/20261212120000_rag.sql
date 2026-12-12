-- Step 1 of docs/SUPABASE_PLAN.md: pgvector, the three schemas, the app role and the retrieval tables.
-- Applied with `npx supabase db push`; never edited in the dashboard. Tested in PGlite (lib/__tests__/sql-rag.test.ts).
--
-- Access model: none of the three schemas is exposed through the Data API, RLS is on for every table, and the
-- Data API roles (anon, authenticated, service_role) get no grants. The server connects as career_app
-- (NOBYPASSRLS, only the policies and grants below); ingest scripts connect as postgres (table owner).

create extension if not exists vector with schema extensions;

create schema if not exists rag;          -- report chunks and their source documents
create schema if not exists agent_state;  -- conversation state (step 5)
create schema if not exists app;          -- rate limit (step 6)

revoke all on schema rag, agent_state, app from public;
-- Supabase's Data API roles: explicit, so no default privilege on the project can open these schemas to them.
revoke all on schema rag, agent_state, app from anon, authenticated, service_role;

-- Functions are executable by PUBLIC by default; switch that off for every function created later in these schemas.
alter default privileges in schema rag revoke execute on functions from public;
alter default privileges in schema agent_state revoke execute on functions from public;
alter default privileges in schema app revoke execute on functions from public;

-- The server's role. No password here: it is set once with `npm run db:set-app-password` (a SCRAM verifier,
-- so the password itself never reaches the database or its logs).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'career_app') then
    create role career_app login nobypassrls nocreatedb nocreaterole noinherit connection limit 20;
  end if;
end
$$;

grant usage on schema rag to career_app;
-- The vector type and its operators live in the extensions schema.
grant usage on schema extensions to career_app;

-- One row per ingested version of a source file. Only one version per file is active; search sees only that one.
create table rag.source_documents (
  id bigint generated always as identity primary key,
  source_file text not null check (source_file <> ''),
  report text not null check (report <> ''),
  year int not null check (year between 1900 and 2100),
  version int not null check (version > 0),
  checksum_sha256 text not null check (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  embedding_model text not null check (embedding_model <> ''),
  embedding_dimensions int not null check (embedding_dimensions = 1536),
  chunk_count int check (chunk_count >= 0),
  status text not null default 'loading' check (status in ('loading', 'active', 'retired')),
  ingested_at timestamptz not null default now(),
  activated_at timestamptz,
  note text,
  unique (source_file, version),
  check (status = 'loading' or (activated_at is not null and chunk_count is not null))
);

create unique index source_documents_one_active on rag.source_documents (source_file) where status = 'active';

-- One row per chunk and document version. chunk_id is the deterministic id from scripts/ingest.ts
-- (e.g. wef-fojr-2025-p140-c0), so the same id exists once per version.
create table rag.chunks (
  document_id bigint not null references rag.source_documents (id) on delete cascade,
  chunk_id text not null check (chunk_id <> ''),
  content text not null,
  embedding extensions.vector(1536) not null,
  page int not null check (page > 0),
  section text,
  subsection text,
  profile text,
  primary key (document_id, chunk_id)
);

-- Exact search, no ANN index (decision D3): a scan over ~900 rows takes milliseconds and a metadata filter
-- always returns the full k. This index only serves the profile filter.
create index chunks_profile on rag.chunks (profile) where profile is not null;

alter table rag.source_documents enable row level security;
alter table rag.chunks enable row level security;

create policy career_app_read on rag.source_documents for select to career_app using (true);
create policy career_app_read on rag.chunks for select to career_app using (true);

revoke all on rag.source_documents, rag.chunks from public, anon, authenticated, service_role;
grant select on rag.source_documents, rag.chunks to career_app;

-- Similarity search over the active version of each document. Distance is cosine distance (1 - cosine similarity),
-- as Chroma returned it. filter keys: source, year, page, section, subsection, profile (all optional).
create function rag.match_chunks(query_embedding extensions.vector(1536), match_count int, filter jsonb default '{}')
returns table (
  chunk_id text,
  content text,
  source text,
  report text,
  year int,
  page int,
  section text,
  subsection text,
  profile text,
  distance double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  select c.chunk_id, c.content, d.source_file, d.report, d.year, c.page, c.section, c.subsection, c.profile,
         c.embedding operator(extensions.<=>) query_embedding as distance
  from rag.chunks c
  join rag.source_documents d on d.id = c.document_id and d.status = 'active'
  where (filter ->> 'source' is null or d.source_file = filter ->> 'source')
    and (filter ->> 'year' is null or d.year = (filter ->> 'year')::int)
    and (filter ->> 'page' is null or c.page = (filter ->> 'page')::int)
    and (filter ->> 'section' is null or c.section = filter ->> 'section')
    and (filter ->> 'subsection' is null or c.subsection = filter ->> 'subsection')
    and (filter ->> 'profile' is null or c.profile = filter ->> 'profile')
  order by distance, c.chunk_id
  limit least(greatest(match_count, 0), 100)
$$;

-- Makes a fully loaded version the active one in a single transaction: the old active version of the same file
-- becomes 'retired' at the same moment, so a search sees either the old chunk set or the new one, never a mix.
-- Called by the ingest scripts (as postgres); the retired version is deleted afterwards.
create function rag.activate_document(p_document_id bigint)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_source text;
  v_count int;
begin
  select source_file into v_source from rag.source_documents where id = p_document_id and status = 'loading';
  if v_source is null then
    raise exception 'document % does not exist or is not loading', p_document_id;
  end if;
  -- Serialise activations of the same file.
  perform 1 from rag.source_documents where source_file = v_source for update;
  select count(*) into v_count from rag.chunks where document_id = p_document_id;
  if v_count = 0 then
    raise exception 'document % has no chunks', p_document_id;
  end if;
  update rag.source_documents set status = 'retired' where source_file = v_source and status = 'active';
  update rag.source_documents set status = 'active', activated_at = now(), chunk_count = v_count where id = p_document_id;
end
$$;

revoke execute on function rag.match_chunks(extensions.vector, int, jsonb) from public, anon, authenticated, service_role;
revoke execute on function rag.activate_document(bigint) from public, anon, authenticated, service_role;
grant execute on function rag.match_chunks(extensions.vector, int, jsonb) to career_app;
