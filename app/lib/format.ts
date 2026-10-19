// Formatting helpers for the token and cost line in the chat UI.
import type { ChatMessage } from "@/app/lib/types";
import type { TurnResult } from "@/lib/contract";

// Small amounts need more digits: $0.0012 rather than $0.00.
export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  return `$${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

// Sum of the turn costs up to and including the given assistant message.
export function runningCost(messages: ChatMessage[], upToId: string): number {
  let total = 0;
  for (const m of messages) {
    if (m.role === "assistant") total += m.usage?.costUsd ?? 0;
    if (m.id === upToId) break;
  }
  return total;
}

export function usageLine(usage: TurnResult["usage"], conversationCostUsd?: number): string {
  const tokens = `Tokens: ${usage.total.inputTokens.toLocaleString("en")} in / ${usage.total.outputTokens.toLocaleString("en")} out (incl. LLM calls inside tools)`;
  const estimated = usage.costSource === "estimated" || usage.costSource === "mixed" ? " (partly estimated)" : "";
  const total = conversationCostUsd !== undefined ? ` · conversation total ${formatUsd(conversationCostUsd)}` : "";
  return `${tokens} · cost ${formatUsd(usage.costUsd)}${estimated}${total}`;
}
