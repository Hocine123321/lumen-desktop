import { describe, expect, it } from 'vitest';
import { buildPlannerPrompt } from '../../src/shared/plannerPrompt';
import { generatedPlanSchema } from '../../src/shared/schemas';
import type { DesktopObservation } from '../../src/shared/types';

const observation: DesktopObservation = {
  activeWindow: {
    id: 'lumen',
    pid: 7,
    title: 'Lumen',
    app: 'Lumen',
    bounds: { x: 0, y: 0, width: 900, height: 600 }
  },
  targets: [
    {
      role: 'window',
      label: 'Inbox - Mozilla Firefox',
      app: 'firefox',
      window: 'Inbox - Mozilla Firefox',
      bounds: { x: 0, y: 0, width: 900, height: 600 },
      source: 'accessibility',
      confidence: 0.9
    },
    {
      role: 'button',
      label: 'Send',
      app: 'firefox',
      window: 'Inbox - Mozilla Firefox',
      bounds: { x: 700, y: 500, width: 90, height: 30 },
      source: 'accessibility',
      confidence: 0.9
    }
  ],
  accessibility: 'ready',
  ocr: 'ready'
};

describe('planner prompt', () => {
  it('documents focus steps, window scoping, and overlapping windows', () => {
    const prompt = buildPlannerPrompt('Switch to Firefox and click Send', observation);
    expect(prompt).toContain('"focus"');
    expect(prompt).toContain('active window may still be Lumen');
    expect(prompt).toContain('Copy app and window');
    expect(prompt).toContain('bring the target window forward');
    expect(prompt).toContain('Inbox - Mozilla Firefox');
  });

  it('accepts focus steps from generated plans', () => {
    const parsed = generatedPlanSchema.parse({
      title: 'Switch and send',
      summary: 'Focus Firefox and click Send.',
      warnings: [],
      steps: [
        {
          kind: 'focus',
          label: 'Focus Firefox',
          target: { role: 'window', label: 'Inbox - Mozilla Firefox', app: 'firefox' },
          requiresApproval: false,
          risk: 'low',
          verification: { kind: 'windowTitle', text: 'Inbox - Mozilla Firefox' }
        },
        {
          kind: 'send',
          label: 'Click Send',
          target: {
            role: 'button',
            label: 'Send',
            app: 'firefox',
            window: 'Inbox - Mozilla Firefox'
          },
          requiresApproval: true,
          risk: 'medium',
          verification: { kind: 'changed', timeoutMs: 1500 }
        }
      ]
    });
    expect(parsed.steps[0].kind).toBe('focus');
  });
});
