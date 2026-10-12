import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import { config, requireEnv } from "@/lib/config";

// Both models talk to OpenRouter through its OpenAI-compatible API.
export function getEmbeddings(): OpenAIEmbeddings {
  return new OpenAIEmbeddings({
    model: config.embeddingModel,
    apiKey: requireEnv("OPENROUTER_API_KEY"),
    configuration: { baseURL: config.openRouterBaseUrl },
  });
}

export function getChatModel(): ChatOpenAI {
  return new ChatOpenAI({
    model: config.chatModel,
    temperature: 0,
    apiKey: requireEnv("OPENROUTER_API_KEY"),
    configuration: { baseURL: config.openRouterBaseUrl },
  });
}
