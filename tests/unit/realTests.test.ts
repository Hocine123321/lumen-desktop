import { describe, expect, it } from 'vitest';
import {
  runRealTest,
  realTestClickPrompt,
  realTestExternalPrompt,
  realTestPlannerPrompt,
  realTestScratchPrompt,
  realTestToken,
  type DialogHandle,
  type RealTestContext
} from '../../src/main/realTests';
import type {
  ActionResult,
  DesktopObservation,
  Plan,
  RealTestPlannerSelection,
  Rect,
  ResolvedTarget
} from '../../src/shared/types';
import { validateRealTestPlan } from '../../src/shared/realTests';

function baseObservation(): DesktopObservation {
  return {
    activeWindow: null,
    targets: [],
    accessibility: 'ready',
    ocr: 'empty'
  };
}

function fakePlan(steps: Plan['steps']): Plan {
  return { id: 'plan-1', title: 'Test plan', summary: 'test', warnings: [], steps };
}

interface FakeState {
  driver: 'xdotool' | 'ydotool' | 'fixture';
  plans: Plan[];
  observation: DesktopObservation;
  scratch: string;
  clickCount: number;
  clickBounds: Rect | null;
  dialog?: Partial<DialogHandle>;
  executeResults?: ActionResult[];
  synthetic: ResolvedTarget[];
  logs: string[];
}

function makeContext(overrides: Partial<FakeState> = {}): {
  ctx: RealTestContext;
  state: FakeState;
  prompts: string[];
} {
  const state: FakeState = {
    driver: 'xdotool',
    plans: [],
    observation: baseObservation(),
    scratch: '',
    clickCount: 0,
    clickBounds: { x: 100, y: 100, width: 200, height: 60 },
    synthetic: [],
    logs: [],
    ...overrides
  };
  const prompts: string[] = [];
  let clock = 1000;
  const dialog: DialogHandle = {
    ok: true,
    detail: 'Dialog opened with zenity.',
    tool: 'zenity',
    waitClosed: async () => true,
    close: async () => undefined,
    ...(state.dialog ?? {})
  };
  const ctx: RealTestContext = {
    log: (level, _category, message) => {
      state.logs.push(`${level}: ${message}`);
    },
    ensureCapture: async () => undefined,
    observe: async () => state.observation,
    plan: async (_planner: RealTestPlannerSelection, prompt) => {
      prompts.push(prompt);
      const next = state.plans.shift();
      if (!next) throw new Error('No fake plan left.');
      return next;
    },
    executeStep: async () => {
      if (state.executeResults && state.executeResults.length > 0) {
        return state.executeResults.shift() as ActionResult;
      }
      return { ok: true, verified: true, detail: 'executed', driver: state.driver };
    },
    driverName: async () => state.driver,
    showView: async () => undefined,
    focusApp: async () => undefined,
    prepareTestsPage: async () => undefined,
    clearScratch: async () => {
      state.scratch = '';
    },
    readScratch: async () => state.scratch,
    readClickTarget: async () => ({ count: state.clickCount, bounds: state.clickBounds }),
    setSyntheticTargets: (targets) => {
      state.synthetic = targets;
    },
    launchDialog: async () => dialog,
    sleep: async () => undefined,
    now: () => {
      clock += 100;
      return clock;
    }
  };
  return { ctx, state, prompts };
}

describe('real-world test prompts and tokens', () => {
  it('builds unique tokens with the expected prefix', () => {
    const token = realTestToken('lumen test', () => 0.1);
    expect(token).toMatch(/^lumen test [a-z]+ \d{4}$/);
    expect(realTestToken('x', () => 0.99999)).toMatch(/^x [a-z]+ 9999$/);
  });

  it('includes the token or window title in test prompts', () => {
    expect(realTestScratchPrompt('lumen test maple 1234')).toContain('lumen test maple 1234');
    expect(realTestScratchPrompt('abc')).toContain('Scratch field');
    expect(realTestClickPrompt()).toContain('Click target');
    expect(realTestExternalPrompt('Lumen test dialog')).toContain('Lumen test dialog');
    expect(realTestPlannerPrompt()).toContain('highlight');
  });
});

describe('validateRealTestPlan', () => {
  it('accepts any non-empty plan for the planner test', () => {
    expect(validateRealTestPlan('planner', { steps: [] }).ok).toBe(false);
    expect(
      validateRealTestPlan('planner', {
        steps: [{ id: '1', kind: 'send', label: 'Send', requiresApproval: true }]
      }).ok
    ).toBe(true);
  });

  it('requires a scratch-targeted type step for the scratch test', () => {
    expect(
      validateRealTestPlan('scratch', {
        steps: [
          {
            id: '1',
            kind: 'type',
            label: 'Type',
            text: 'hello',
            target: { role: 'textField', label: 'Scratch field', app: 'Lumen' }
          }
        ]
      }).ok
    ).toBe(true);
    const wrongTarget = validateRealTestPlan('scratch', {
      steps: [
        {
          id: '1',
          kind: 'type',
          label: 'Type',
          text: 'hello',
          target: { role: 'textField', label: 'Search', app: 'Firefox' }
        }
      ]
    });
    expect(wrongTarget.ok).toBe(false);
    expect(wrongTarget.error).toContain('scratch field');
  });

  it('rejects unsafe kinds, approval steps, and oversized plans', () => {
    expect(
      validateRealTestPlan('click-target', {
        steps: [
          {
            id: '1',
            kind: 'click',
            label: 'Click target',
            target: { role: 'button', label: 'Click target' },
            requiresApproval: true
          }
        ]
      }).error
    ).toContain('approval-gated');
    expect(
      validateRealTestPlan('click-target', {
        steps: [
          { id: '1', kind: 'send', label: 'Send' },
          {
            id: '2',
            kind: 'click',
            label: 'Click',
            target: { role: 'button', label: 'Click target' }
          }
        ]
      }).error
    ).toContain('"send"');
    expect(
      validateRealTestPlan('click-target', {
        steps: [
          { id: '1', kind: 'click', label: 'A', target: { label: 'Click target' } },
          { id: '2', kind: 'click', label: 'B', target: { label: 'Click target' } },
          { id: '3', kind: 'click', label: 'C', target: { label: 'Click target' } },
          { id: '4', kind: 'click', label: 'D', target: { label: 'Click target' } }
        ]
      }).error
    ).toContain('at most 3');
  });

  it('requires a click step for click tests and flags missing targets/text', () => {
    expect(
      validateRealTestPlan('click-target', {
        steps: [{ id: '1', kind: 'wait', label: 'Wait', amount: 1 }]
      }).error
    ).toContain('no click step');
    expect(
      validateRealTestPlan('external-window', {
        steps: [{ id: '1', kind: 'click', label: 'Click' }]
      }).error
    ).toContain('no semantic target');
    expect(
      validateRealTestPlan('scratch', {
        steps: [{ id: '1', kind: 'type', label: 'Type', text: 'hi' }]
      }).error
    ).toContain('does not target the Lumen scratch field');
  });
});

describe('runRealTest', () => {
  const planner = { provider: 'gemini' as const };

  it('rejects the scripted provider', async () => {
    const { ctx } = makeContext();
    const result = await runRealTest('planner', { provider: 'scripted' }, ctx);
    expect(result.status).toBe('failed');
    expect(result.message).toContain('live AI planner');
  });

  it('passes the planner test without executing any steps', async () => {
    const { ctx, state, prompts } = makeContext({
      plans: [
        fakePlan([{ id: '1', kind: 'highlight', label: 'Highlight OK', target: { label: 'OK' } }])
      ]
    });
    const result = await runRealTest('planner', planner, ctx);
    expect(result.status).toBe('passed');
    expect(result.message).toContain('1 step');
    expect(prompts[0]).toContain('Show me where to click');
    expect(state.synthetic).toEqual([]);
  });

  it('fails when the planner returns an unsafe plan for an action test', async () => {
    const { ctx } = makeContext({
      plans: [fakePlan([{ id: '1', kind: 'send', label: 'Send' }])]
    });
    const result = await runRealTest('click-target', planner, ctx);
    expect(result.status).toBe('failed');
    expect(result.message).toContain('not allowed');
  });

  it('skips action tests with the fixture driver', async () => {
    const { ctx } = makeContext({ driver: 'fixture' });
    const result = await runRealTest('scratch', planner, ctx);
    expect(result.status).toBe('skipped');
    expect(result.message).toContain('fixture driver');
  });

  it('passes the scratch test only when the field contains the typed text', async () => {
    const { ctx, state, prompts } = makeContext({
      plans: [
        fakePlan([
          {
            id: '1',
            kind: 'type',
            label: 'Type in scratch',
            text: 'lumen test maple 1234',
            target: { role: 'textField', label: 'Scratch field', app: 'Lumen' }
          }
        ])
      ]
    });
    const originalExecute = ctx.executeStep;
    ctx.executeStep = async (step) => {
      if (step.kind === 'type') {
        const match = /"([^"]+)"/.exec(prompts[0] ?? '');
        state.scratch += match ? match[1] : step.text ?? '';
      }
      return originalExecute(step);
    };
    const result = await runRealTest('scratch', planner, ctx);
    expect(result.status).toBe('passed');
    expect(result.message).toMatch(/lumen test [a-z]+ \d{4}/);
    expect(prompts[0]).toMatch(/lumen test [a-z]+ \d{4}/);
  });

  it('click-target passes when the real click increments the counter once', async () => {
    const { ctx, state } = makeContext({
      plans: [
        fakePlan([
          {
            id: '1',
            kind: 'click',
            label: 'Click target',
            target: { role: 'button', label: 'Click target', app: 'Lumen' }
          }
        ])
      ]
    });
    state.executeResults = [{ ok: true, verified: false, detail: 'xdotool click', driver: 'xdotool' }];
    const originalExecute = ctx.executeStep;
    ctx.executeStep = async (step) => {
      state.clickCount += 1;
      return originalExecute(step);
    };
    const result = await runRealTest('click-target', planner, ctx);
    expect(result.status).toBe('passed');
    expect(state.clickCount).toBe(1);
  });

  it('click-target fails when the counter does not change', async () => {
    const { ctx } = makeContext({
      plans: [
        fakePlan([
          {
            id: '1',
            kind: 'click',
            label: 'Click target',
            target: { role: 'button', label: 'Click target', app: 'Lumen' }
          }
        ])
      ]
    });
    const result = await runRealTest('click-target', planner, ctx);
    expect(result.status).toBe('failed');
    expect(result.message).toContain('changed by 0');
  });

  it('skips external-window when no dialog toolkit is available', async () => {
    const { ctx } = makeContext({
      dialog: { ok: false, detail: 'No GUI dialog toolkit available.' }
    });
    const result = await runRealTest('external-window', planner, ctx);
    expect(result.status).toBe('skipped');
    expect(result.message).toContain('No GUI dialog toolkit');
  });

  it('passes external-window when the dialog closes', async () => {
    const { ctx } = makeContext({
      plans: [
        fakePlan([
          {
            id: '1',
            kind: 'click',
            label: 'Click OK',
            target: { role: 'button', label: 'OK', app: 'Zenity' }
          }
        ])
      ]
    });
    const result = await runRealTest('external-window', planner, ctx);
    expect(result.status).toBe('passed');
    expect(result.message).toContain('temporary window');
  });
});
