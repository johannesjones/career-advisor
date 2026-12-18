// An in-process Postgres (PGlite, with pgvector) that has every migration in supabase/migrations/ applied, in order.
// No server and no network. The stubs stand in for what a Supabase project already has before any migration runs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";

const MIGRATIONS_DIR = "supabase/migrations";

const SUPABASE_STUBS = `
  create schema extensions;
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema extensions to anon, authenticated, service_role;
`;

// pg_cron exists only on the Supabase project, so its migrations (files ending in _cron.sql) are not applied here.
export const isCronMigration = (file: string) => file.endsWith("_cron.sql");

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && !isCronMigration(f))
    .sort();
}

export async function migratedDatabase(): Promise<PGlite> {
  const db = await PGlite.create({ extensions: { vector } });
  await db.exec(SUPABASE_STUBS);
  for (const file of migrationFiles()) await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  return db;
}

// Runs fn as another role (SET ROLE) and switches back to the superuser afterwards, also on errors.
export async function asRole<T>(db: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}

// PGlite as a pg-style pool for code that takes one (the LangGraph checkpointer), running every statement as `role`.
// PGlite has one connection, so a client holds it from connect() to release(): its BEGIN ... COMMIT cannot interleave
// with other statements. Statements outside a client wait for it, as on a pool with one connection.
export function pgliteAsPool(db: PGlite, role: string) {
  let queue: Promise<void> = Promise.resolve();
  const acquire = async (): Promise<() => void> => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const previous = queue;
    queue = previous.then(() => held);
    await previous;
    return release;
  };
  const run = async (text: string, params?: unknown[]) => {
    const result = await db.query(text, params as unknown[] | undefined);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    async query(text: string, params?: unknown[]) {
      const release = await acquire();
      try {
        await db.exec(`set role ${role}`);
        return await run(text, params);
      } finally {
        await db.exec("reset role");
        release();
      }
    },
    async connect() {
      const release = await acquire();
      await db.exec(`set role ${role}`);
      return {
        query: run,
        release: () => {
          void db.exec("reset role").finally(release);
        },
      };
    },
    async end() {},
    // Resolves once no statement is queued or running. A failed LangGraph run returns its error while its checkpoint
    // writes are still running; a test waits for them before it reads the database directly.
    async idle() {
      for (;;) {
        const current = queue;
        await current;
        await new Promise((resolve) => setImmediate(resolve));
        if (current === queue) return;
      }
    },
  };
}
