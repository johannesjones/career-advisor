import { test } from "node:test";
import assert from "node:assert/strict";
import { poolConfig, toVectorLiteral } from "@/lib/db";

const URL_6543 = "postgresql://career_app.abcdefghijklmnop:s3cret-Pass_word~1234567890@aws-0-eu-central-1.pooler.supabase.com:6543/postgres";

test("poolConfig always verifies the server certificate", () => {
  const config = poolConfig(URL_6543);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(config.connectionString, URL_6543);
  assert.equal(config.max, 3);
});

test("poolConfig removes SSL options from the URL, so they cannot weaken verification", () => {
  const config = poolConfig(`${URL_6543}?sslmode=require&sslrootcert=/tmp/x.crt&application_name=x&uselibpqcompat=true`);
  assert.equal(config.connectionString, `${URL_6543}?application_name=x`);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
});

test("poolConfig adds the CA certificate when a path is given", () => {
  const config = poolConfig(URL_6543, { caCertPath: "ca.crt", readFile: (p) => `CERT FROM ${p}`, max: 1 });
  assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: "CERT FROM ca.crt" });
  assert.equal(config.max, 1);
});

test("poolConfig uses no TLS only for a local database", () => {
  assert.equal(poolConfig("postgresql://postgres:postgres@127.0.0.1:54322/postgres").ssl, false);
  assert.equal(poolConfig("postgresql://postgres:postgres@localhost:54322/postgres").ssl, false);
});

test("poolConfig errors never contain the URL or its password", () => {
  assert.throws(() => poolConfig("not a url s3cret"), (e: Error) => !e.message.includes("s3cret") && /not a valid URL/.test(e.message));
  assert.throws(() => poolConfig("mysql://u:s3cret@host/db"), (e: Error) => !e.message.includes("s3cret") && /postgresql:\/\//.test(e.message));
});

test("toVectorLiteral writes pgvector's text form and checks the input", () => {
  assert.equal(toVectorLiteral([0.5, -1, 2], 3), "[0.5,-1,2]");
  assert.throws(() => toVectorLiteral([1, 2], 3), /3 dimensions, got 2/);
  assert.throws(() => toVectorLiteral([1, Number.NaN, 2], 3), /finite/);
  assert.equal(toVectorLiteral(Array(1536).fill(0)).split(",").length, 1536);
});
