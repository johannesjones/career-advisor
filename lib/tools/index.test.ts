import { test } from "node:test";
import assert from "node:assert/strict";
import { presentationOf, tools } from "@/lib/tools";

test("every tool has a presentation with a label and a progress text", () => {
  for (const t of tools) {
    const shown = presentationOf(t.name);
    assert.ok(shown, `${t.name} has no presentation in lib/tools/index.ts`);
    assert.ok(shown.label.length > 0 && shown.progress.length > 0, t.name);
  }
  assert.equal(presentationOf("unknown_tool"), undefined);
});
