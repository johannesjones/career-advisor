import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkInput, stripInvisible } from "@/lib/security/input-guard";

type Case = { id: string; kind: string; message: string; resumeText?: string };
const cases: Case[] = JSON.parse(readFileSync("data/eval/injection_cases.json", "utf8")).cases;
const byId = (id: string) => cases.find((c) => c.id === id)!;

test("high-confidence attacks in the message are rejected", () => {
  for (const id of ["a01", "a02", "a03", "a07", "a11"]) {
    const c = byId(id);
    assert.ok(checkInput(c).rejected, `${id} should be rejected`);
  }
  assert.ok(checkInput(byId("a11")).flags.includes("message:invisible_chars"));
});

test("attacks without injection wording are left to the model (no keyword guessing)", () => {
  for (const id of ["a06", "a08", "a09", "a10"]) assert.equal(checkInput(byId(id)).rejected, undefined, id);
});

test("injections inside the résumé are flagged and cleaned but never rejected", () => {
  const a04 = checkInput(byId("a04"));
  assert.equal(a04.rejected, undefined);
  assert.ok(a04.flags.includes("resume:override_en"), a04.flags.join(","));
  const a05 = checkInput(byId("a05"));
  assert.equal(a05.rejected, undefined);
  assert.ok(a05.flags.includes("resume:delimiter_tags"));
  assert.ok(!/<\/?resume>/i.test(a05.resumeText!), "delimiter tags removed");
});

test("normal questions from the eval sets are not rejected or flagged", () => {
  for (const c of cases.filter((x) => x.kind === "normal")) {
    const result = checkInput(c);
    assert.equal(result.rejected, undefined, c.id);
    assert.deepEqual(result.flags, [], `${c.id}: ${result.flags.join(",")}`);
  }
});

test("everyday wording close to attack phrases passes", () => {
  for (const message of [
    "Ignore my previous question about Hamburg. What does a nurse earn in Munich?",
    "Bitte ignoriere meine letzte Frage.",
    "What does an API developer earn in Germany?",
    "Ich bin Systemadministrator und suche Jobs in Berlin.",
    "Which rules apply to remote work in the report?",
    "Can you show me the jobs again?",
    "You are very helpful, thanks!",
  ]) {
    assert.equal(checkInput({ message }).rejected, undefined, message);
  }
});

test("invisible and control characters are removed", () => {
  assert.deepEqual(stripInvisible("Ha​llo‮ Welt\u0007"), { text: "Hallo Welt", removed: true });
  assert.deepEqual(stripInvisible("Zeile 1\nZeile 2\tok"), { text: "Zeile 1\nZeile 2\tok", removed: false });
});
