import { describe, expect, it } from 'vitest';
import { fetchWithProviderRetry } from '../../src/shared/providerHttp';

function response(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => '',
    json: async () => ({})
  } as unknown as Response;
}

describe('provider HTTP retries', () => {
  it('retries transient 5xx and network failures before succeeding', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return response(503);
      if (calls === 2) throw new Error('offline');
      return response(200);
    }) as unknown as typeof fetch;

    const result = await fetchWithProviderRetry(fetchImpl, 'https://example.test', {}, { baseDelayMs: 1 });
    expect(result.status).toBe(200);
    expect(calls).toBe(3);
  });

  it('does not retry client errors and stops after the retry limit', async () => {
    let clientCalls = 0;
    const clientFetch = (async () => {
      clientCalls += 1;
      return response(404);
    }) as unknown as typeof fetch;
    const clientResult = await fetchWithProviderRetry(
      clientFetch,
      'https://example.test',
      {},
      { baseDelayMs: 1 }
    );
    expect(clientResult.status).toBe(404);
    expect(clientCalls).toBe(1);

    let failingCalls = 0;
    const failingFetch = (async () => {
      failingCalls += 1;
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(
      fetchWithProviderRetry(failingFetch, 'https://example.test', {}, { baseDelayMs: 1 })
    ).rejects.toThrow('offline');
    expect(failingCalls).toBe(3);
  });
});
