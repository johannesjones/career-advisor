import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SAMPLE_RESUME } from "@/app/lib/sample-resume";

test("the browser's sample résumé is the same text as the fictional developer fixture", () => {
  assert.equal(SAMPLE_RESUME, readFileSync("lib/tools/fixtures/resume-fictional-developer.txt", "utf8"));
  assert.match(SAMPLE_RESUME, /\(fictional\)/);
});
