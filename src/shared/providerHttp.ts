function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProviderRetryOptions {
  retries?: number;
  baseDelayMs?: number;
}

/**
 * Retry transient provider failures (network errors, HTTP 429, and 5xx) a
 * bounded number of times before surfacing an error. Client errors such as
 * 400/401/403/404 are returned immediately.
 */
export async function fetchWithProviderRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options: ProviderRetryOptions = {}
): Promise<Response> {
  const retries = options.retries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 220;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchImpl(url, init);
      const transient = response.status === 429 || response.status >= 500;
      if (!transient || attempt >= retries) return response;
      await delay(baseDelayMs * (attempt + 1));
    } catch (error) {
      lastError = error;
      if (attempt >= retries) throw error;
      await delay(baseDelayMs * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
