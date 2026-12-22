import { describe, expect, it } from 'vitest';
import { requestGeminiPlan } from '../../src/shared/geminiProvider';
import type { DesktopObservation } from '../../src/shared/types';

const observation: DesktopObservation = {
  activeWindow: {
    id: '1',
    pid: 42,
    title: 'Lumen target',
    app: 'Xmessage',
    bounds: { x: 0, y: 0, width: 400, height: 200 }
  },
  targets: [
    {
      role: 'text',
      label: 'OK',
      bounds: { x: 80, y: 100, width: 40, height: 24 },
      source: 'ocr',
      confidence: 0.9
    }
  ],
  accessibility: 'empty',
  ocr: 'ready',
  notice: 'No accessibility applications are registered; using OCR fallback.'
};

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
  it('sends the observation and parses a semantic plan', async () => {
    let seenUrl = '';
    let seenBody = '';
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenBody = String(init?.body ?? '');
      return responseWith({
        title: 'Click OK',
        summary: 'Click the OK button and verify the screen changed.',
        warnings: [],
        steps: [
          {
            kind: 'click',
            label: 'Click OK',
            target: { role: 'button', label: 'OK', exact: true },
            requiresApproval: false,
            risk: 'low',
            verification: { kind: 'changed', timeoutMs: 1500 }
          }
        ]
      });
    }) as unknown as typeof fetch;

    const plan = await requestGeminiPlan({
      apiKey: 'test-key',
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });

    expect(seenUrl).toContain('gemini-4-neon:generateContent');
    expect(seenUrl.toLowerCase()).not.toContain('openai');
    const body = JSON.parse(seenBody) as {
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    const sentPrompt = body.contents[0].parts[0].text;
    expect(sentPrompt).toContain('"label":"OK"');
    expect(sentPrompt).toContain('Lumen target');
    expect(plan.title).toBe('Click OK');
    expect(plan.steps[0].kind).toBe('click');
    expect(plan.steps[0].target).toEqual({ role: 'button', label: 'OK', exact: true });
    expect(plan.steps[0].verification?.kind).toBe('changed');
    expect(plan.id).toMatch(/^gemini-/);
  });

  it('requires a key, a prompt, and an observation', async () => {
    await expect(
      requestGeminiPlan({ apiKey: ' ', prompt: 'Do something', observation })
    ).rejects.toThrow('Gemini API key is required');
    await expect(
      requestGeminiPlan({ apiKey: 'test-key', prompt: ' ', observation })
    ).rejects.toThrow('Enter a request');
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
      requestGeminiPlan({ apiKey: 'test-key', prompt: 'Do something', observation, fetchImpl })
    ).rejects.toThrow('invalid JSON');
  });

  it('rejects plans whose target is not semantic', async () => {
    const fetchImpl = (async () =>
      responseWith({
        title: 'Bad target',
        summary: 'Uses a raw string target.',
        warnings: [],
        steps: [
          {
            kind: 'click',
            label: 'Click somewhere',
            target: 'Chart toolbar',
            requiresApproval: false,
            risk: 'low'
          }
        ]
      })) as unknown as typeof fetch;

    await expect(
      requestGeminiPlan({ apiKey: 'test-key', prompt: 'Click it', observation, fetchImpl })
    ).rejects.toThrow();
  });
});
