// Call one agent tool by hand and print its JSON result.
//   npm run try-tool -- search_knowledge_base '{"query":"Which skills are growing fastest?"}'
//   npm run try-tool -- analyze_resume '{"resumeText":"…","targetRole":"Data Analyst"}'   (resumeText goes in as the
//   run's context, as the API attaches it; the model-facing arguments are only targetRole)
import { tools } from "@/lib/tools";

async function main() {
  const [name, rawArgs = "{}"] = process.argv.slice(2);
  const selected = tools.find((t) => t.name === name);
  if (!selected) throw new Error(`Usage: npm run try-tool -- <name> '<json args>'. Tools: ${tools.map((t) => t.name).join(", ")}`);

  const { resumeText, ...args } = JSON.parse(rawArgs);
  const started = performance.now();
  // Schema validation errors are thrown by LangChain before the tool body runs; the agent reports them back to the model.
  const output: string = await (selected as { invoke: (a: unknown, config?: unknown) => Promise<string> }).invoke(args, resumeText ? { context: { resumeText } } : undefined);
  console.log(JSON.stringify(JSON.parse(output), null, 2));
  console.error(`\n${name} took ${Math.round(performance.now() - started)} ms`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
