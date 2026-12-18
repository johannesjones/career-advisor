// Multi-turn CLI chat with the career advisor agent.
//   search_knowledge_base uses Postgres (DATABASE_URL in .env.local); VECTOR_STORE=chroma needs npm run chroma
//   The conversation is stored like the web app's: in Supabase (agent_state, as career_app through DATABASE_URL), and
//   deleted 24 hours after its last message. Pass the printed id to continue it later:
//   npm run chat [-- --thread <uuid>]
// Type "exit" to quit. The CLI cannot attach a résumé (the web UI's "Attach résumé" does); résumé text typed into a
// message is not analysed (decision D1, option d, docs/SUPABASE_PLAN.md).
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { beforeTurn, streamTurn } from "@/lib/agent/agent";

async function main() {
  const { values } = parseArgs({ options: { thread: { type: "string" } } });
  const threadId = values.thread ?? randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(threadId)) {
    console.error("--thread must be a conversation id printed by an earlier run (a lower-case UUID).");
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, terminal: false });
  console.log(`Career advisor (thread ${threadId}). Type "exit" to quit.\n`);
  process.stdout.write("You: ");

  // Async line iteration buffers input, so piped multi-line input works as well as typing.
  for await (const line of rl) {
    const input = line.trim();
    if (!process.stdin.isTTY) console.log(input); // echo piped input so the transcript is readable
    if (input === "exit") break;
    if (!input) {
      process.stdout.write("You: ");
      continue;
    }

    let answerStarted = false;
    try {
      await beforeTurn(threadId);
      for await (const event of streamTurn(threadId, input)) {
        if (event.type === "tool_start") console.log(`  [tool] ${event.name} ${JSON.stringify(event.args)} ...`);
        else if (event.type === "tool_end") console.log(`  [tool] ${event.call.name} ${event.call.ok ? "ok" : "ERROR"}: ${event.call.summary}`);
        else if (event.type === "token") {
          if (!answerStarted) process.stdout.write("\nAdvisor: ");
          answerStarted = true;
          process.stdout.write(event.text);
        } else if (event.type === "answer_replaced") {
          console.log(`\n\n  [answer replaced by the output check]\nAdvisor: ${event.answer}`);
        } else {
          if (!answerStarted) process.stdout.write(`\nAdvisor: ${event.result.answer}`); // e.g. the limit message, which is not streamed
          const { sources, usage } = event.result;
          if (sources.length) {
            console.log("\n\n  Sources:");
            for (const s of sources) console.log(`   - ${s.title}${s.page ? `, p. ${s.page}` : ""}${s.url ? ` (${s.url})` : ""}`);
          }
          console.log(
            `\n  Tokens: agent ${usage.agent.inputTokens} in / ${usage.agent.outputTokens} out; ` +
              `incl. tools ${usage.total.inputTokens} in / ${usage.total.outputTokens} out; model calls ${usage.modelCalls}; ` +
              `cost $${usage.costUsd.toFixed(6)} (${usage.costSource})\n`,
          );
        }
      }
    } catch (error) {
      console.log(`\n  Error: ${error instanceof Error ? error.message : error}\n`);
    }
    process.stdout.write("You: ");
  }
  rl.close();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
