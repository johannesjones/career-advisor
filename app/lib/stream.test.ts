import { test } from "node:test";
import assert from "node:assert/strict";
import { readEvents } from "@/app/lib/stream";

test("readEvents parses NDJSON split across arbitrary chunks", async () => {
  const lines = ['{"type":"token","text":"Hal"}', '{"type":"token","text":"lo"}', '{"type":"error","code":"x","message":"y"}'];
  const raw = new TextEncoder().encode(lines.join("\n") + "\n");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < raw.length; i += 7) controller.enqueue(raw.slice(i, i + 7)); // split mid-line and mid-character
      controller.close();
    },
  });
  const events = [];
  for await (const e of readEvents(body)) events.push(e);
  assert.deepEqual(events, lines.map((l) => JSON.parse(l)));
});
