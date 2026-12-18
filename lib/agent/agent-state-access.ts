// What supabase/migrations/…_agent_state.sql is meant to grant, in one place: checked in PGlite
// (lib/__tests__/sql-agent-state.test.ts) and against the project (scripts/check-agent-state.ts).
import { readFileSync } from "node:fs";

export const AGENT_STATE_TABLES = ["checkpoint_migrations", "checkpoints", "checkpoint_blobs", "checkpoint_writes", "threads"] as const;
export const CHECKPOINTER_TABLES = ["checkpoint_migrations", "checkpoints", "checkpoint_blobs", "checkpoint_writes"] as const;
export const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;
export const AGENT_STATE_FUNCTIONS = ["agent_state.begin_turn(text)", "agent_state.delete_thread(text)", "agent_state.purge_expired_threads()"] as const;
export const API_ROLES = ["anon", "authenticated", "service_role"] as const;

// Exactly what the checkpointer's SQL runs (upserts update checkpoints and writes); threads only through the functions.
export const CAREER_APP_TABLE_PRIVILEGES: Record<string, string[]> = {
  checkpoint_migrations: [],
  checkpoints: ["SELECT", "INSERT", "UPDATE"],
  checkpoint_blobs: ["SELECT", "INSERT"],
  checkpoint_writes: ["SELECT", "INSERT", "UPDATE"],
  threads: [],
};

export const NO_TABLE_PRIVILEGES: Record<string, string[]> = Object.fromEntries(AGENT_STATE_TABLES.map((t) => [t, []]));

export const PURGE_JOB = {
  name: "agent-state-purge-expired-threads",
  schedule: "*/15 * * * *",
  command: "select agent_state.purge_expired_threads()",
};

// The installed checkpointer package's own migration list (dist/migrations.js, getMigrations) for a schema.
export function packageMigrationStatements(schema = "agent_state"): string[] {
  const source = readFileSync("node_modules/@langchain/langgraph-checkpoint-postgres/dist/migrations.js", "utf8");
  return [...source.matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\$\{SCHEMA_TABLES\.(\w+)\}/g, `"${schema}".$1`));
}

// Columns and primary keys of the checkpointer tables, as a comparable list (the same query in PGlite and on the project).
export const TABLE_SHAPE_SQL = `
  select c.table_name::text, c.ordinal_position::int, c.column_name::text, c.data_type::text, c.is_nullable::text,
         c.column_default::text,
         (select coalesce(array_agg(a.attname::text order by k.ord), '{}')
            from pg_index i
            join unnest(i.indkey) with ordinality as k(attnum, ord) on true
            join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
           where i.indrelid = format('%I.%I', c.table_schema, c.table_name)::regclass and i.indisprimary) as primary_key
    from information_schema.columns c
   where c.table_schema = 'agent_state' and c.table_name = any($1)
   order by c.table_name, c.ordinal_position`;
