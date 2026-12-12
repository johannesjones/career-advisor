import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { checkPassword, scramSha256Verifier, VERIFIER_PATTERN } from "@/lib/security/scram";

test("the verifier matches the one Postgres computes for the same password, salt and iterations", async () => {
  const db = await PGlite.create();
  try {
    const password = "correct-horse.battery_staple~2026";
    await db.exec(`set password_encryption = 'scram-sha-256'; create role scram_check login password '${password}'`);
    const { rows } = await db.query<{ rolpassword: string }>("select rolpassword from pg_authid where rolname = 'scram_check'");
    const stored = rows[0].rolpassword;
    const [, iterations, salt] = stored.match(/^SCRAM-SHA-256\$(\d+):([^$]+)\$/)!;
    assert.equal(scramSha256Verifier(password, Buffer.from(salt, "base64"), Number(iterations)), stored);

    // A verifier sent with ALTER ROLE is stored as is (the password never reaches the server).
    const own = scramSha256Verifier(password);
    await db.exec(`alter role scram_check with password '${own}'`);
    const { rows: after } = await db.query<{ rolpassword: string }>("select rolpassword from pg_authid where rolname = 'scram_check'");
    assert.equal(after[0].rolpassword, own);
  } finally {
    await db.close();
  }
});

test("the verifier has the expected shape and a fresh salt each time", () => {
  const a = scramSha256Verifier("x".repeat(30));
  const b = scramSha256Verifier("x".repeat(30));
  assert.match(a, VERIFIER_PATTERN);
  assert.match(a, /^SCRAM-SHA-256\$4096:/);
  assert.notEqual(a, b);
});

test("checkPassword wants 24+ characters that need no URL encoding", () => {
  assert.equal(checkPassword("A".repeat(24)), undefined);
  assert.equal(checkPassword("abc-DEF_123.456~ghi-JKL_789"), undefined);
  assert.match(checkPassword("short")!, /at least 24/);
  assert.match(checkPassword(`${"a".repeat(24)}@`)!, /only letters/);
  assert.match(checkPassword(`${"a".repeat(24)}é`)!, /only letters/);
});
