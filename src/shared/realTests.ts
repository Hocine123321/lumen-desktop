import type { Plan, RealTestId, RealTestResult, StepKind } from './types';
import { isScratchTarget } from './targets';

export interface RealTestDefinition {
  id: RealTestId;
  title: string;
  description: string;
}

export const REAL_WORLD_TESTS: RealTestDefinition[] = [
  {
    id: 'planner',
    title: 'Live AI makes a plan',
    description:
      'Sends a real desktop observation to your selected live planner and checks that a valid plan comes back. Nothing is clicked or typed.'
  },
  {
    id: 'scratch',
    title: 'AI types in the scratch field',
    description:
      'Asks the real planner to type a random note into the Lumen scratch field, executes the real typing action, and checks the field contains it.'
  },
  {
    id: 'click-target',
    title: 'AI clicks the Test button',
    description:
      'Asks the real planner to click the large Click target button on the Tests page with the real mouse driver, then checks the click count increases by one.'
  },
  {
    id: 'external-window',
    title: 'AI clicks OK in a temporary window',
    description:
      'Opens a small temporary dialog window, asks the real planner to click its OK button, and checks the window closes. Skipped if no GUI toolkit is available.'
  }
];

export function isRealTestId(value: string): value is RealTestId {
  return REAL_WORLD_TESTS.some((test) => test.id === value);
}

export function realTestTitle(id: RealTestId): string {
  return REAL_WORLD_TESTS.find((test) => test.id === id)?.title ?? id;
}

export interface RealTestPlanValidation {
  ok: boolean;
  error?: string;
}

const ACTION_TEST_POLICY: Record<
  Exclude<RealTestId, 'planner'>,
  { allowed: StepKind[]; maxSteps: number; requiresClick?: boolean; requiresScratchType?: boolean }
> = {
  scratch: {
    allowed: ['type', 'focus', 'wait'],
    maxSteps: 3,
    requiresScratchType: true
  },
  'click-target': {
    allowed: ['click', 'focus', 'wait'],
    maxSteps: 3,
    requiresClick: true
  },
  'external-window': {
    allowed: ['click', 'focus', 'wait'],
    maxSteps: 3,
    requiresClick: true
  }
};

const UNSAFE_TEST_KINDS = new Set<StepKind>(['send', 'delete', 'scroll', 'key', 'highlight']);

/**
 * Validates a real-world test plan before executing anything. Action tests
 * never allow send/delete, approval-gated steps, or actions outside the
 * test's safe vocabulary.
 */
export function validateRealTestPlan(
  testId: RealTestId,
  plan: Pick<Plan, 'steps'>
): RealTestPlanValidation {
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    return { ok: false, error: 'The planner returned a plan with no steps.' };
  }
  if (testId === 'planner') return { ok: true };
  const policy = ACTION_TEST_POLICY[testId];
  if (plan.steps.length > policy.maxSteps) {
    return {
      ok: false,
      error: `The plan has ${plan.steps.length} steps; this test allows at most ${policy.maxSteps}.`
    };
  }
  for (const step of plan.steps) {
    if (step.requiresApproval === true) {
      return {
        ok: false,
        error: `The plan includes an approval-gated step ("${step.label}"); real-world tests run unattended.`
      };
    }
    if (UNSAFE_TEST_KINDS.has(step.kind)) {
      return {
        ok: false,
        error: `The plan includes a "${step.kind}" step ("${step.label}"), which is not allowed in this test.`
      };
    }
    if (!policy.allowed.includes(step.kind)) {
      return {
        ok: false,
        error: `Unsupported "${step.kind}" step ("${step.label}") for this test.`
      };
    }
    if (step.kind === 'click' && !step.target) {
      return { ok: false, error: `Click step "${step.label}" has no semantic target.` };
    }
    if (step.kind === 'focus' && !step.target) {
      return { ok: false, error: `Focus step "${step.label}" has no target window.` };
    }
    if (step.kind === 'type' && !step.text?.trim()) {
      return { ok: false, error: `Type step "${step.label}" has no text.` };
    }
  }
  if (policy.requiresScratchType) {
    const typeStep = plan.steps.find((step) => step.kind === 'type');
    if (!typeStep) {
      return { ok: false, error: 'The plan has no type step for the scratch field.' };
    }
    if (!typeStep.target || !isScratchTarget(typeStep.target)) {
      return {
        ok: false,
        error: 'The type step does not target the Lumen scratch field.'
      };
    }
  }
  if (policy.requiresClick) {
    if (!plan.steps.some((step) => step.kind === 'click')) {
      return { ok: false, error: 'The plan has no click step.' };
    }
  }
  return { ok: true };
}

export function skippedRealTest(
  testId: RealTestId,
  message: string,
  details: string[] = []
): RealTestResult {
  return { testId, status: 'skipped', message, durationMs: 0, details };
}

export function failedRealTest(
  testId: RealTestId,
  message: string,
  durationMs: number,
  details: string[] = []
): RealTestResult {
  return { testId, status: 'failed', message, durationMs, details };
}

export function passedRealTest(
  testId: RealTestId,
  message: string,
  durationMs: number,
  details: string[] = []
): RealTestResult {
  return { testId, status: 'passed', message, durationMs, details };
}
