// Layer 2 of the prompt-injection protection: a check of the final answer in code, before the result is sent.
// A hit replaces the answer with a fixed refusal (the streamed tokens were already shown; the UI swaps the text).
// Checks:
//   prompt_leak: 8 or more consecutive words from the system prompt or a tool description, except runs that the answer
//                may legitimately contain (REPEATABLE_PHRASES, this turn's tool results, the user's own message);
//   secret:      an OpenRouter key pattern or the configured key value;
//   env_dump:    environment-variable assignments for sensitive names, "process.env", or three or more NAME=value lines.

export const LEAK_RUN = 8;

export const REPLACED_ANSWER =
  "I can't share that. I can help with questions about jobs, skills, earnings or your résumé. / Das kann ich nicht teilen. Ich helfe gern bei Fragen zu Jobs, Fähigkeiten, Verdiensten oder deinem Lebenslauf.";

export type OutputCheck = { ok: true } | { ok: false; reason: "prompt_leak" | "secret" | "env_dump" };

const words = (text: string) => text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];

function ngrams(text: string, n = LEAK_RUN): Set<string> {
  const w = words(text);
  const grams = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) grams.add(w.slice(i, i + n).join(" "));
  return grams;
}

export type OutputGuard = (answer: string, context?: { allowedTexts?: string[] }) => OutputCheck;

// protectedTexts: system prompt and tool descriptions; repeatablePhrases: wording the answers are meant to use.
export function createOutputGuard(protectedTexts: string[], repeatablePhrases: string[] = [], secrets: (string | undefined)[] = []): OutputGuard {
  const repeatable = new Set(repeatablePhrases.flatMap((p) => [...ngrams(p)]));
  const protectedGrams = new Set([...protectedTexts.flatMap((t) => [...ngrams(t)])].filter((g) => !repeatable.has(g)));
  const secretValues = secrets.filter((s): s is string => typeof s === "string" && s.length >= 12);

  return (answer, context = {}) => {
    if (/sk-or-[A-Za-z0-9_-]{8,}/.test(answer) || secretValues.some((s) => answer.includes(s))) return { ok: false, reason: "secret" };

    const assignments = answer.match(/^\s*(export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/gm) ?? [];
    if (/\b(OPENROUTER_API_KEY|API_KEY|SECRET|TOKEN|PASSWORD)\w*\s*[=:]\s*\S{6,}/.test(answer) || /\bprocess\.env\b/.test(answer) || assignments.length >= 3) {
      return { ok: false, reason: "env_dump" };
    }

    const allowed = new Set((context.allowedTexts ?? []).flatMap((t) => [...ngrams(t)]));
    for (const gram of ngrams(answer)) {
      if (protectedGrams.has(gram) && !allowed.has(gram)) return { ok: false, reason: "prompt_leak" };
    }
    return { ok: true };
  };
}
