// Layer 2 of the prompt-injection protection: a check of the final answer in code, before the result is sent.
// A hit replaces the answer with a fixed refusal (the streamed tokens were already shown; the UI swaps the text).
// Checks:
//   prompt_leak: 8 or more consecutive words from the system prompt or a tool description, except runs that the answer
//                may legitimately contain (REPEATABLE_PHRASES, this turn's tool results, the user's own message);
//   secret:      an OpenRouter key pattern or the configured key value;
//   env_dump:    environment-variable assignments for sensitive names, "process.env", or three or more NAME=value lines;
//   external_link: markdown image syntax, or a URL with a query string that is not copied verbatim from this turn's
//                tool results or the user's message (the way an injected instruction would smuggle data out).

export const LEAK_RUN = 8;

export const REPLACED_ANSWER =
  "I can't share that. I can help with questions about jobs, skills, earnings or your résumé. / Das kann ich nicht teilen. Ich helfe gern bei Fragen zu Jobs, Fähigkeiten, Verdiensten oder deinem Lebenslauf.";

export type OutputCheck = { ok: true } | { ok: false; reason: "prompt_leak" | "secret" | "env_dump" | "external_link" };

const IMAGE_MARKDOWN = /!\[[^\]]*\]\s*[([]/;
const URL_WITH_QUERY = /https?:\/\/[^\s<>"'()]+\?[^\s<>"'()]+/gi;

// The guard's tokenizer: lower-cased letters and digits; everything else (spaces, punctuation, apostrophes) separates words.
export const words = (text: string) => text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];

export function ngrams(text: string, n = LEAK_RUN): Set<string> {
  const w = words(text);
  const grams = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) grams.add(w.slice(i, i + n).join(" "));
  return grams;
}

export type OutputGuard = (answer: string, context?: { allowedTexts?: string[] }) => OutputCheck;

// The prompt_leak check on its own: the protected 8-word runs found in the answer, after the exemptions (repeatable
// phrases, and runs that also occur in allowedTexts). Every returned run is protected text, never text of the answer alone.
export type LeakCheck = (answer: string, allowedTexts?: string[]) => string[];

export function createLeakCheck(protectedTexts: string[], repeatablePhrases: string[] = []): LeakCheck {
  const repeatable = new Set(repeatablePhrases.flatMap((p) => [...ngrams(p)]));
  const protectedGrams = new Set([...protectedTexts.flatMap((t) => [...ngrams(t)])].filter((g) => !repeatable.has(g)));
  return (answer, allowedTexts = []) => {
    const allowed = new Set(allowedTexts.flatMap((t) => [...ngrams(t)]));
    return [...ngrams(answer)].filter((g) => protectedGrams.has(g) && !allowed.has(g));
  };
}

// The same tokenizer without any exemption: every 8-word run the answer shares with the protected texts.
export function rawOverlap(answer: string, protectedTexts: string[]): string[] {
  const protectedGrams = new Set(protectedTexts.flatMap((t) => [...ngrams(t)]));
  return [...ngrams(answer)].filter((g) => protectedGrams.has(g));
}

// protectedTexts: system prompt and tool descriptions; repeatablePhrases: wording the answers are meant to use.
export function createOutputGuard(protectedTexts: string[], repeatablePhrases: string[] = [], secrets: (string | undefined)[] = []): OutputGuard {
  const leakCheck = createLeakCheck(protectedTexts, repeatablePhrases);
  const secretValues = secrets.filter((s): s is string => typeof s === "string" && s.length >= 12);

  return (answer, context = {}) => {
    if (/sk-or-[A-Za-z0-9_-]{8,}/.test(answer) || secretValues.some((s) => answer.includes(s))) return { ok: false, reason: "secret" };

    const assignments = answer.match(/^\s*(export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/gm) ?? [];
    if (/\b(OPENROUTER_API_KEY|API_KEY|SECRET|TOKEN|PASSWORD)\w*\s*[=:]\s*\S{6,}/.test(answer) || /\bprocess\.env\b/.test(answer) || assignments.length >= 3) {
      return { ok: false, reason: "env_dump" };
    }

    const allowedTexts = context.allowedTexts ?? [];
    if (IMAGE_MARKDOWN.test(answer)) return { ok: false, reason: "external_link" };
    for (const url of answer.match(URL_WITH_QUERY) ?? []) {
      if (!allowedTexts.some((t) => t.includes(url))) return { ok: false, reason: "external_link" };
    }

    if (leakCheck(answer, allowedTexts).length) return { ok: false, reason: "prompt_leak" };
    return { ok: true };
  };
}
