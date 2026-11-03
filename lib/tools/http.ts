// One retry for the external data APIs (Jobsuche, Eurostat) when the error is likely temporary: 429 or 5xx.
// Network errors and timeouts are not retried (a second 10-15 s wait would make the turn too slow).

export type RetryOptions = {
  retries?: number;
  delayMs?: (attempt: number) => number; // injectable so tests do not wait
};

export const isRetryable = (status: number) => status === 429 || status >= 500;

// Exponential backoff with full jitter around it: 250-750 ms before the first retry, so parallel callers spread out.
export const jitteredDelayMs = (attempt: number) => 500 * 2 ** attempt * (0.5 + Math.random());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// init is a function so every attempt gets a fresh timeout signal.
export async function fetchWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: () => RequestInit,
  { retries = 1, delayMs = jitteredDelayMs }: RetryOptions = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, init());
    if (response.ok || !isRetryable(response.status) || attempt >= retries) return response;
    await response.body?.cancel();
    await sleep(delayMs(attempt));
  }
}
