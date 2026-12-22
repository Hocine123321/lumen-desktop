import { describe, expect, it } from 'vitest';
import { requestGeminiPlan } from '../../src/shared/geminiProvider';

function responseWith(plan: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }]
    }),
    text: async () => ''
  } as unknown as Response;
}

describe('Gemini text planner adapter', () => {
  it('parses a text-only Gemini plan', async () => {
    let seenUrl = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return responseWith({
        title: 'Bar chart',
        summary: 'Change the chart type and move the legend.',
        warnings: [],
        steps: [
          {
            kind: 'highlight',
            label: 'Show the chart type control',
            target: 'Chart toolbar',
            requiresApproval: false,
            risk: 'low'
          }
        ]
      });
    }) as unknown as typeof fetch;

    const plan = await requestGeminiPlan({
      apiKey: 'test-key',
      prompt: 'Make this a bar chart.',
      fetchImpl
    });

    expect(seenUrl).toContain('gemini-4-neon:generateContent');
    expect(plan.title).toBe('Bar chart');
    expect(plan.steps[0].kind).toBe('highlight');
    expect(plan.id).toMatch(/^gemini-/);
  });

  it('requires a key and a prompt', async () => {
    await expect(requestGeminiPlan({ apiKey: ' ', prompt: 'Do something' })).rejects.toThrow(
      'Gemini API key is required'
    );
    await expect(requestGeminiPlan({ apiKey: 'test-key', prompt: ' ' })).rejects.toThrow(
      'Enter a request'
    );
  });

  it('reports invalid JSON without using an OpenAI model', async () => {
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }),
        text: async () => ''
      }) as unknown as Response) as unknown as typeof fetch;

    await expect(
      requestGeminiPlan({ apiKey: 'test-key', prompt: 'Do something', fetchImpl })
    ).rejects.toThrow('invalid JSON');
  });
});
