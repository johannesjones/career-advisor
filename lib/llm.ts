import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import { config, requireEnv } from "@/lib/config";
import { assertTracingOff } from "@/lib/security/tracing";

// LangChain retries failed calls itself (default 6 retries with backoff) and the OpenAI client waits up to 10 minutes;
// both are capped so a slow or failing OpenRouter call ends the turn with an error instead of hanging it.
export const LLM_TIMEOUT_MS = 30_000;
export const LLM_MAX_RETRIES = 2;

// Both models talk to OpenRouter through its OpenAI-compatible API.
export function getEmbeddings(): OpenAIEmbeddings {
  return new OpenAIEmbeddings({
    model: config.embeddingModel,
    apiKey: requireEnv("OPENROUTER_API_KEY"),
    timeout: LLM_TIMEOUT_MS,
    maxRetries: LLM_MAX_RETRIES,
    configuration: { baseURL: config.openRouterBaseUrl },
  });
}

// Every chat model (the agent's and the résumé extraction's) refuses to exist while LangSmith tracing is on, so scripts
// are covered as well as the server (lib/security/tracing.ts).
export function getChatModel(): ChatOpenAI {
  assertTracingOff();
  return new ChatOpenAI({
    model: config.chatModel,
    temperature: 0,
    apiKey: requireEnv("OPENROUTER_API_KEY"),
    timeout: LLM_TIMEOUT_MS,
    maxRetries: LLM_MAX_RETRIES,
    configuration: { baseURL: config.openRouterBaseUrl },
  });
}
