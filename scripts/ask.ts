// Quick CLI test of the RAG chain.
//   npm run ask -- "Which skills are growing fastest?"
//   npm run ask -- "What labour-market churn is expected?" --profile Germany
import { parseArgs } from "node:util";
import { answerQuestion } from "@/lib/rag/chain";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { profile: { type: "string" }, k: { type: "string" } },
  });
  const question = positionals.join(" ");
  if (!question.trim()) throw new Error('Usage: npm run ask -- "your question" [--profile Germany] [--k 5]');

  const filter = values.profile ? { profile: values.profile } : undefined;
  const { answerable, answer, sources } = await answerQuestion(question, { k: values.k ? Number(values.k) : undefined, filter });

  console.log(`\nQ: ${question}${filter ? `  (filter: ${JSON.stringify(filter)})` : ""}\n\nA (answerable: ${answerable}): ${answer}\n\nSources:${sources.length ? "" : " none"}`);
  for (const s of sources) {
    console.log(`  [${s.ref}] ${s.report}, ${s.subsection ?? s.section}${s.profile ? ` (${s.profile})` : ""}, p. ${s.page}  (distance ${s.distance.toFixed(3)})`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
