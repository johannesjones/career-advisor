// The thread lifecycle without a database: the in-memory store's rules with a fake clock, and the Postgres store's
// calls, sweep interval and error mapping against a fake client. The SQL functions themselves run in PGlite
// (lib/__tests__/sql-agent-state.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BEGIN_TURN_SQL,
  createMemoryThreadStore,
  createPostgresThreadStore,
  DELETE_THREAD_SQL,
  PURGE_SQL,
  STORE_UNREACHABLE_MESSAGE,
  withStoreErrors,
  type PoolLike,
} from "@/lib/agent/thread-store";
import { describeError } from "@/lib/api/chat";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

test("in memory: a thread expires 24 hours after its last message; checked before each turn, swept at most every 15 minutes", async () => {
  let t = 0;
  const deleted: string[] = [];
  const store = createMemoryThreadStore({ checkpointer: { deleteThread: async (id: string) => void deleted.push(id) }, now: () => t });

  await store.beforeTurn("a"); // t = 0
  t = 23 * HOUR;
  await store.beforeTurn("a"); // 23 h after the last message: kept, and the clock restarts
  assert.deepEqual(deleted, []);
  await store.beforeTurn("b"); // t = 23 h
  t = 23 * HOUR + 24 * HOUR;
  await store.beforeTurn("a"); // 24 h after a's last message: deleted before the turn; b is 24 h old too and swept
  assert.deepEqual(deleted.sort(), ["a", "b"]);

  deleted.length = 0;
  await store.beforeTurn("c");
  t += 5 * MINUTE;
  await store.beforeTurn("d"); // 5 min later: no sweep, nothing expired anyway
  t += 24 * HOUR;
  await store.beforeTurn("d"); // the sweep (more than 15 min since the last) removes a (new message at 47 h), c and d
  assert.deepEqual(deleted.sort(), ["a", "c", "d"]);

  deleted.length = 0;
  await store.reset("d"); // "New conversation": deleted now and no longer tracked
  assert.deepEqual(deleted, ["d"]);
  t += 25 * HOUR;
  await store.beforeTurn("e");
  assert.deepEqual(deleted, ["d"]); // the reset thread is no longer tracked, so the later sweep does not touch it
});

function fakeDb(fail?: (text: string) => unknown) {
  const calls: { text: string; params?: unknown[] }[] = [];
  return {
    calls,
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      const error = fail?.(text);
      if (error) throw error;
      return { rows: [] };
    },
  };
}

test("in Postgres: begin_turn before every turn, the purge at most every 15 minutes per instance, delete_thread on reset", async () => {
  let t = 0;
  const db = fakeDb();
  const store = createPostgresThreadStore(db, { now: () => t });
  const id = "6f1c1f3e-8d6a-4f55-9a43-0d6b1f1e2a10";
  await store.beforeTurn(id);
  t += 14 * MINUTE;
  await store.beforeTurn(id);
  t += MINUTE;
  await store.beforeTurn(id);
  await store.reset(id);
  assert.deepEqual(db.calls, [
    { text: PURGE_SQL, params: undefined },
    { text: BEGIN_TURN_SQL, params: [id] },
    { text: BEGIN_TURN_SQL, params: [id] },
    { text: PURGE_SQL, params: undefined },
    { text: BEGIN_TURN_SQL, params: [id] },
    { text: DELETE_THREAD_SQL, params: [id] },
  ]);
});

test("an unreachable database becomes a readable conversation-store error, logged without password or URL; our own SQL errors stay as they are", async () => {
  const lines: string[] = [];
  const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:6543 postgresql://career_app.x:hunter2-secret@host/db"), { code: "ECONNREFUSED" });
  const store = createPostgresThreadStore(fakeDb(() => refused), { log: (l) => lines.push(l) });
  await assert.rejects(store.beforeTurn("x"), (error: Error) => error.message === STORE_UNREACHABLE_MESSAGE && error.cause === refused);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).event, "conversation_store_unreachable");
  assert.ok(!lines[0].includes("postgresql://"));
  assert.deepEqual(describeError(new Error(STORE_UNREACHABLE_MESSAGE)).code, "conversation_store_unavailable");

  const constraint = Object.assign(new Error("new row violates check constraint"), { code: "23514", severity: "ERROR" });
  await assert.rejects(createPostgresThreadStore(fakeDb(() => constraint), { log: (l) => lines.push(l) }).reset("x"), (e) => e === constraint);
  assert.equal(lines.length, 1);

  // a failed purge is retried on the next turn, not skipped for 15 minutes
  let failPurge = true;
  const db = fakeDb((text) => (text === PURGE_SQL && failPurge ? refused : undefined));
  const retrying = createPostgresThreadStore(db, { now: () => 0, log: () => {} });
  await assert.rejects(retrying.beforeTurn("x"));
  failPurge = false;
  await retrying.beforeTurn("x");
  assert.deepEqual(db.calls.map((c) => c.text), [PURGE_SQL, PURGE_SQL, BEGIN_TURN_SQL]);
});

test("the checkpointer's pool maps errors on queries, on connect and inside a transaction, and passes release through", async () => {
  const refused = Object.assign(new Error("timeout expired"), { code: "ETIMEDOUT" });
  const released: unknown[] = [];
  const pool: PoolLike = {
    query: async () => {
      throw refused;
    },
    connect: async () => ({
      query: async (text: string) => {
        if (text === "COMMIT") throw refused;
        return { rows: [] };
      },
      release: (e) => void released.push(e),
    }),
    end: async () => {},
  };
  const wrapped = withStoreErrors(pool, () => {});
  await assert.rejects(wrapped.query("select 1"), { message: STORE_UNREACHABLE_MESSAGE });
  const client = await wrapped.connect();
  await client.query("BEGIN");
  await assert.rejects(client.query("COMMIT"), { message: STORE_UNREACHABLE_MESSAGE });
  client.release();
  assert.deepEqual(released, [undefined]);
  const failingConnect = withStoreErrors({ ...pool, connect: async () => Promise.reject(refused) }, () => {});
  await assert.rejects(failingConnect.connect(), { message: STORE_UNREACHABLE_MESSAGE });
});
