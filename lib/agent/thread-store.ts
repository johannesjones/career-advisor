// Where conversations live and how they end (decisions D2 and D7, docs/SUPABASE_PLAN.md, step 5b).
//   Postgres (the server): the checkpointer's tables in schema agent_state, and agent_state.threads with an expiry per
//     thread. Before every turn agent_state.begin_turn deletes the thread if it has expired and sets a new expiry 24
//     hours ahead; at most every 15 minutes per instance the app also runs agent_state.purge_expired_threads, as pg_cron
//     does every 15 minutes; "New conversation" runs agent_state.delete_thread. Deleting a thread row takes all of its
//     checkpointer rows with it (foreign keys, supabase/migrations/20261218120000_agent_state.sql).
//   Memory (tests, evals): a MemorySaver with the same rules kept in a Map.
import type { Pool } from "pg";
import type { MemorySaver } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { CONVERSATION_STORE_UNREACHABLE } from "@/lib/contract";
import { isUnreachable, logUnreachable, type Queryable } from "@/lib/rag/pg-store";

export const THREAD_TTL_MS = 24 * 60 * 60 * 1000; // decision D2: 24 hours after the last message (in SQL: begin_turn)
export const SWEEP_INTERVAL_MS = 15 * 60 * 1000; // annex A3: the app-side sweep runs at most every 15 minutes
export const AGENT_STATE_SCHEMA = "agent_state";

export type ThreadStore = {
  // Before every turn of a thread: an expired thread is deleted first, then the thread counts as active now.
  beforeTurn: (threadId: string) => Promise<void>;
  // "New conversation": the thread and all of its state.
  reset: (threadId: string) => Promise<void>;
};

// The message names no host, role or driver detail (it reaches the browser); the driver's error is logged on the server.
export const STORE_UNREACHABLE_MESSAGE = `${CONVERSATION_STORE_UNREACHABLE}: the database did not answer. Please try again in a minute.`;

export function toStoreError(error: unknown, log?: (line: string) => void): unknown {
  if (error instanceof Error && error.message.includes(CONVERSATION_STORE_UNREACHABLE)) return error;
  if (!isUnreachable(error)) return error;
  logUnreachable(error, log, "conversation_store_unreachable");
  return new Error(STORE_UNREACHABLE_MESSAGE, { cause: error });
}

type ClientLike = { query: (text: string, params?: unknown[]) => Promise<unknown>; release: (error?: Error | boolean) => void };
export type PoolLike = { query: (text: string, params?: unknown[]) => Promise<unknown>; connect: () => Promise<ClientLike>; end: () => Promise<void> };

// The pool the checkpointer gets: the same pool, with every unreachable-database error turned into STORE_UNREACHABLE_MESSAGE.
export function withStoreErrors(pool: PoolLike, log?: (line: string) => void): PoolLike {
  const mapped = <T>(promise: Promise<T>): Promise<T> =>
    promise.catch((error: unknown) => {
      throw toStoreError(error, log);
    });
  return {
    query: (text, params) => mapped(pool.query(text, params)),
    connect: async () => {
      const client = await mapped(pool.connect());
      return { query: (text, params) => mapped(client.query(text, params)), release: (error) => client.release(error) };
    },
    end: () => pool.end(),
  };
}

// The checkpointer for the server. It never runs its setup(): the tables come from the migration, and career_app has no CREATE.
export function createPostgresCheckpointer(pool: PoolLike): PostgresSaver {
  return new PostgresSaver(withStoreErrors(pool) as unknown as Pool, undefined, { schema: AGENT_STATE_SCHEMA });
}

export const BEGIN_TURN_SQL = "select agent_state.begin_turn($1) as expired";
export const DELETE_THREAD_SQL = "select agent_state.delete_thread($1)";
export const PURGE_SQL = "select agent_state.purge_expired_threads() as deleted";

export function createPostgresThreadStore(db: Queryable, options: { sweepMs?: number; now?: () => number; log?: (line: string) => void } = {}): ThreadStore {
  const { sweepMs = SWEEP_INTERVAL_MS, now = Date.now, log } = options;
  let lastSweep = Number.NEGATIVE_INFINITY;
  const run = async (text: string, params?: unknown[]) => {
    try {
      return await db.query(text, params);
    } catch (error) {
      throw toStoreError(error, log);
    }
  };
  return {
    async beforeTurn(threadId) {
      const t = now();
      if (t - lastSweep >= sweepMs) {
        await run(PURGE_SQL);
        lastSweep = t;
      }
      await run(BEGIN_TURN_SQL, [threadId]);
    },
    async reset(threadId) {
      await run(DELETE_THREAD_SQL, [threadId]);
    },
  };
}

// The same rules for a MemorySaver: a thread whose last message is ttlMs old is deleted before the new message is added,
// and at most every sweepMs every expired thread is deleted too.
export function createMemoryThreadStore(options: { checkpointer: Pick<MemorySaver, "deleteThread">; ttlMs?: number; sweepMs?: number; now?: () => number }): ThreadStore {
  const { checkpointer, ttlMs = THREAD_TTL_MS, sweepMs = SWEEP_INTERVAL_MS, now = Date.now } = options;
  const lastMessage = new Map<string, number>();
  let lastSweep = Number.NEGATIVE_INFINITY;
  const expired = (at: number, t: number) => t - at >= ttlMs;
  return {
    async beforeTurn(threadId) {
      const t = now();
      if (t - lastSweep >= sweepMs) {
        lastSweep = t;
        for (const [id, at] of [...lastMessage]) {
          if (!expired(at, t)) continue;
          await checkpointer.deleteThread(id);
          lastMessage.delete(id);
        }
      }
      const at = lastMessage.get(threadId);
      if (at !== undefined && expired(at, t)) await checkpointer.deleteThread(threadId);
      lastMessage.set(threadId, t);
    },
    async reset(threadId) {
      await checkpointer.deleteThread(threadId);
      lastMessage.delete(threadId);
    },
  };
}
