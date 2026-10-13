// Token and cost accounting for every chat-model call in a turn, including the calls made inside tools.
// Cost source: OpenRouter returns usage.cost (USD) with every response. For streamed calls the last two chunks both carry
// the full usage and LangChain adds them up when merging, so the cost is taken per call as the maximum seen on a chunk.
// If no cost is reported, it is estimated from the token counts and MODEL_PRICES.
import { BaseCallbackHandler, type HandleLLMNewTokenCallbackFields, type NewTokenIndices } from "@langchain/core/callbacks/base";
import type { LLMResult } from "@langchain/core/outputs";
import { config, MODEL_PRICES } from "@/lib/config";

export type TokenUsage = { inputTokens: number; outputTokens: number };
export type CostSource = "openrouter" | "estimated" | "mixed" | "none";

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | undefined {
  const price = MODEL_PRICES[model];
  if (!price) return undefined;
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}

type UsageMessage = {
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
  response_metadata?: { usage?: { cost?: number }; model_name?: string };
};

const reportedCost = (m?: UsageMessage) => (typeof m?.response_metadata?.usage?.cost === "number" ? m.response_metadata.usage.cost : undefined);

export class CostTracker extends BaseCallbackHandler {
  name = "cost_tracker";
  usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  costUsd = 0;
  calls = 0;
  private sources = new Set<"openrouter" | "estimated">();
  private streamedCost = new Map<string, number>();

  constructor(private model: string = config.chatModel) {
    super();
  }

  async handleLLMNewToken(_token: string, _idx: NewTokenIndices, runId: string, _parent?: string, _tags?: string[], fields?: HandleLLMNewTokenCallbackFields) {
    const cost = reportedCost((fields?.chunk as { message?: UsageMessage } | undefined)?.message);
    if (cost !== undefined) this.streamedCost.set(runId, Math.max(this.streamedCost.get(runId) ?? 0, cost));
  }

  async handleLLMEnd(output: LLMResult, runId: string) {
    for (const generations of output.generations) {
      for (const g of generations) {
        const message = (g as { message?: UsageMessage }).message;
        if (!message) continue;
        const input = message.usage_metadata?.input_tokens ?? 0;
        const outputTokens = message.usage_metadata?.output_tokens ?? 0;
        this.usage.inputTokens += input;
        this.usage.outputTokens += outputTokens;
        this.calls++;

        let cost: number | undefined;
        if (this.streamedCost.has(runId)) cost = this.streamedCost.get(runId); // streamed: per-chunk maximum
        else if (!this.isStreamedMerge(message)) cost = reportedCost(message); // not streamed: the message's own cost
        if (cost !== undefined) {
          this.costUsd += cost;
          this.sources.add("openrouter");
        } else {
          this.addEstimate(message, input, outputTokens);
        }
      }
    }
    this.streamedCost.delete(runId);
  }

  // A merged stream message has concatenated metadata strings (e.g. finish_reason "stopstop").
  private isStreamedMerge(message: UsageMessage): boolean {
    const fr = (message.response_metadata as { finish_reason?: string } | undefined)?.finish_reason;
    return typeof fr === "string" && /^(stop|tool_calls){2,}$/.test(fr);
  }

  private addEstimate(message: UsageMessage, input: number, output: number) {
    const estimate = estimateCostUsd(message.response_metadata?.model_name ?? this.model, input, output) ?? estimateCostUsd(this.model, input, output);
    if (estimate !== undefined) {
      this.costUsd += estimate;
      this.sources.add("estimated");
    }
  }

  get costSource(): CostSource {
    if (this.sources.size === 0) return "none";
    if (this.sources.size === 2) return "mixed";
    return [...this.sources][0];
  }
}
