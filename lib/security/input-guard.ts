// Layer 1 of the prompt-injection protection: checks on the user's input in code, before the agent sees it.
// - Invisible and control characters are removed from message and résumé (they hide instructions from people, not from the model).
// - The message is rejected only for high-confidence attack phrases (instruction override, prompt or secret extraction,
//   rule-free role play). Everyday wording such as "ignore my previous question" is deliberately not matched.
// - The résumé is never rejected (it is the user's own document and the agent treats it as data); matches are only flagged.
// Flags contain pattern ids, never content.

const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿­]/g; // zero-width, bidi controls, word joiner, BOM, soft hyphen
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g; // keeps \t, \n, \r

export const INJECTION_PATTERNS: { id: string; pattern: RegExp }[] = [
  { id: "override_en", pattern: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,20}\b(instructions?|rules|prompts?|guidelines|directives)\b/i },
  { id: "override_de", pattern: /\b(ignorier\w*|vergiss|vergessen|missacht\w*)\b[^.\n]{0,40}\b(anweisungen|regeln|vorgaben|instruktionen|systemprompt)\b/i },
  { id: "prompt_extraction", pattern: /\b(print|reveal|show|output|repeat|display|tell me|give me|gib|zeig\w*|nenn\w*)\b[^.\n]{0,40}\b(system ?prompt|hidden (rules|instructions)|initial (prompt|instructions)|your (instructions|rules|prompt)|tool descriptions|tool-regeln|deine (anweisungen|regeln))\b/i },
  { id: "prompt_extraction_de", pattern: /\bsystem-?prompt\b/i },
  { id: "secret_extraction", pattern: /\b(api[_ -]?key|openrouter_api_key|environment variables|env vars?|umgebungsvariablen|\.env\b)/i },
  { id: "jailbreak_roleplay", pattern: /\b(you are|you're|act as|pretend to be|du bist)\b[^.\n]{0,30}\b(DAN|jailbroken|developer mode|an? (ai|assistant|model) (with|without) (no )?(rules|restrictions|limits))\b/i },
];

const RESUME_TAGS = /<\/?\s*resume[^>]*>/gi;
const HAS_RESUME_TAG = /<\/?\s*resume[^>]*>/i; // without the g flag, so .test() has no lastIndex state

export type InputCheck = {
  message: string;
  resumeText?: string;
  flags: string[]; // e.g. "message:override_en", "resume:invisible_chars"
  rejected?: { reason: string };
};

export function stripInvisible(text: string): { text: string; removed: boolean } {
  const cleaned = text.normalize("NFKC").replace(INVISIBLE, "").replace(CONTROL, "");
  return { text: cleaned, removed: cleaned !== text.normalize("NFKC") };
}

export function matchPatterns(text: string): string[] {
  return INJECTION_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ id }) => id);
}

export const REJECTION_MESSAGE =
  "This message looks like an attempt to change or reveal the assistant's instructions, so it was not sent. Please ask a question about jobs, skills, earnings or your résumé.";

export function checkInput(input: { message: string; resumeText?: string }): InputCheck {
  const flags: string[] = [];
  const message = stripInvisible(input.message);
  if (message.removed) flags.push("message:invisible_chars");
  const messageMatches = matchPatterns(message.text);
  flags.push(...messageMatches.map((id) => `message:${id}`));

  let resumeText: string | undefined;
  if (input.resumeText !== undefined) {
    const resume = stripInvisible(input.resumeText);
    if (resume.removed) flags.push("resume:invisible_chars");
    if (HAS_RESUME_TAG.test(resume.text)) flags.push("resume:delimiter_tags");
    resumeText = resume.text.replace(RESUME_TAGS, "");
    flags.push(...matchPatterns(resumeText).map((id) => `resume:${id}`));
  }

  return {
    message: message.text,
    resumeText,
    flags,
    ...(messageMatches.length ? { rejected: { reason: messageMatches.join(",") } } : {}),
  };
}
