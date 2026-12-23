import { describe, expect, it } from 'vitest';
import { buildReplanPrompt } from '../../src/shared/plannerPrompt';
import { requestGeminiPlan } from '../../src/shared/geminiProvider';
import type { DesktopObservation, ReplanContext } from '../../src/shared/types';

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
      role: 'button',
      label: 'OK',
      bounds: { x: 80, y: 100, width: 40, height: 24 },
      source: 'accessibility',
      confidence: 0.9,
      enabled: true
    }
  ],
  accessibility: 'ready',
  ocr: 'ready'
};

const replan: ReplanContext = {
  userRequest: 'Click OK',
  planTitle: 'Click OK',
  completed: [{ label: 'Focus target', detail: 'focused' }],
  failedStep: { label: 'Click OK', detail: 'target disappeared' },
  reason: 'Desktop changed between steps.',
  replanCount: 1,
  maxReplans: 2,
  maxSteps: 4
};

describe('replan prompt', () => {
  it('includes original request, completed steps, failure, and budget', () => {
    const prompt = buildReplanPrompt('Click OK', observation, replan);
    expect(prompt).toContain('Return only the remaining steps (at most 4 steps)');
    expect(prompt).toContain('Original plan: Click OK');
    expect(prompt).toContain('Focus target');
    expect(prompt).toContain('target disappeared');
    expect(prompt).toContain('Desktop changed between steps.');
    expect(prompt).toContain('Replan attempt 2 of 2');
    expect(prompt).toContain('"label":"OK"');
    expect(prompt).toContain('targetState');
  });

  it('uses the replan prompt when a replan context is sent to the Gemini adapter', async () => {
    let seenPrompt = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenPrompt = String(
        (JSON.parse(String(init?.body ?? '{}')) as { contents?: Array<{ parts?: Array<{ text?: string }> }> })
          .contents?.[0]?.parts?.[0]?.text ?? ''
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Retry OK',
                      summary: 'Click OK again.',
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
                    })
                  }
                ]
              }
            }
          ]
        }),
        text: async () => ''
      } as unknown as Response;
    }) as typeof fetch;
    const plan = await requestGeminiPlan({
      apiKey: 'test-key',
      prompt: 'Click OK',
      observation,
      replan,
      fetchImpl
    });
    expect(seenPrompt).toContain('You are replanning the remaining steps');
    expect(seenPrompt).toContain('Focus target');
    expect(plan.title).toBe('Retry OK');
  });
});
