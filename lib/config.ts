// Central configuration. Secrets come from the environment only (.env.local).
export const config = {
  openRouterBaseUrl: "https://openrouter.ai/api/v1",
  chatModel: "openai/gpt-4o-mini",
  embeddingModel: "openai/text-embedding-3-small",
  chroma: { host: "localhost", port: 8000 },
  collectionName: "wef_future_of_jobs_2025",
} as const;

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}. Copy .env.example to .env.local and fill it in.`);
  return value;
}
