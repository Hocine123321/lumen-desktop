import { describe, expect, it } from 'vitest';
import {
  MAX_REPLAN_STEPS,
  MAX_REPLANS,
  MAX_TOTAL_STEPS,
  boundReplanPlan,
  canReplan,
  decideAfterFailure,
  remainingStepBudget,
  replanContextFor,
  replanStepLimit,
  scriptedReplanSteps,
  shouldRetryStep,
  unexpectedScreenChange
} from '../../src/shared/controlLoop';
import { getScriptedPlan } from '../../src/shared/scriptedProvider';

describe('control loop policy', () => {
  it('allows bounded replans within the total step budget', () => {
    expect(canReplan({ replans: 0, totalSteps: 0 })).toBe(true);
    expect(canReplan({ replans: MAX_REPLANS, totalSteps: 2 })).toBe(false);
    expect(canReplan({ replans: 0, totalSteps: MAX_TOTAL_STEPS })).toBe(false);
  });

  it('replans recoverable failures and stops when the budget is spent', () => {
    expect(decideAfterFailure({ kind: 'resolution', executed: false, budget: { replans: 0, totalSteps: 1 } })).toBe('replan');
    expect(decideAfterFailure({ kind: 'verification', executed: true, budget: { replans: 0, totalSteps: 1 } })).toBe('replan');
    expect(decideAfterFailure({ kind: 'driver', executed: true, budget: { replans: 0, totalSteps: 1 } })).toBe('replan');
    expect(decideAfterFailure({ kind: 'fatal', executed: false, budget: { replans: 0, totalSteps: 1 } })).toBe('error');
    expect(decideAfterFailure({ kind: 'verification', executed: true, budget: { replans: MAX_REPLANS, totalSteps: 2 } })).toBe('error');
  });

  it('retries transient step failures without repeating risky actions', () => {
    expect(
      shouldRetryStep({
        kind: 'resolution',
        executed: false,
        retryIndex: 0,
        requiresApproval: false,
        actionKind: 'click'
      })
    ).toBe(true);
    expect(
      shouldRetryStep({
        kind: 'resolution',
        executed: false,
        retryIndex: 1,
        requiresApproval: false,
        actionKind: 'click'
      })
    ).toBe(false);
    expect(
      shouldRetryStep({
        kind: 'driver',
        executed: false,
        retryIndex: 1,
        requiresApproval: false,
        actionKind: 'key'
      })
    ).toBe(true);
    expect(
      shouldRetryStep({
        kind: 'driver',
        executed: false,
        retryIndex: 2,
        requiresApproval: false,
        actionKind: 'key'
      })
    ).toBe(false);
    expect(
      shouldRetryStep({
        kind: 'verification',
        executed: true,
        retryIndex: 0,
        requiresApproval: true,
        actionKind: 'send'
      })
    ).toBe(false);
    expect(
      shouldRetryStep({
        kind: 'verification',
        executed: true,
        retryIndex: 0,
        requiresApproval: false,
        actionKind: 'click'
      })
    ).toBe(true);
    expect(
      shouldRetryStep({
        kind: 'fatal',
        executed: false,
        retryIndex: 0,
        requiresApproval: false,
        actionKind: 'click'
      })
    ).toBe(false);
  });

  it('detects only forward screen-change sequences between steps', () => {
    expect(unexpectedScreenChange(2, 2)).toBe(false);
    expect(unexpectedScreenChange(2, 3)).toBe(true);
    expect(unexpectedScreenChange(0, 0)).toBe(false);
  });

  it('builds replan context with budget and completed history', () => {
    const plan = getScriptedPlan('show-me');
    const context = replanContextFor({
      userRequest: 'Click OK',
      plan,
      completed: [{ label: 'Find OK', detail: 'done' }],
      failedStep: { label: 'Click OK', detail: 'not found' },
      reason: 'target disappeared',
      replanCount: 1
    });
    expect(context.userRequest).toBe('Click OK');
    expect(context.planTitle).toBe(plan.title);
    expect(context.completed).toHaveLength(1);
    expect(context.failedStep?.label).toBe('Click OK');
    expect(context.maxReplans).toBe(MAX_REPLANS);
    expect(context.maxSteps).toBe(MAX_REPLAN_STEPS);
    expect(context.replanCount).toBe(1);
  });

  it('keeps scripted replans deterministic and removes completed steps', () => {
    const plan = getScriptedPlan('type-note');
    const remaining = scriptedReplanSteps(plan, [plan.steps[0].label]);
    expect(remaining.steps.length).toBeLessThanOrEqual(plan.steps.length);
    expect(remaining.steps.some((step) => step.label === plan.steps[0].label)).toBe(false);
    const done = scriptedReplanSteps(plan, plan.steps.map((step) => step.label));
    expect(done.steps).toHaveLength(1);
    expect(done.steps[0].kind).toBe('wait');
  });

  it('computes the remaining step budget', () => {
    expect(remainingStepBudget(0)).toBe(MAX_TOTAL_STEPS);
    expect(remainingStepBudget(MAX_TOTAL_STEPS)).toBe(0);
  });

  it('bounds replanned plans to the replan step limit and the remaining total budget', () => {
    expect(replanStepLimit(0)).toBe(MAX_REPLAN_STEPS);
    expect(replanStepLimit(MAX_TOTAL_STEPS - 2)).toBe(2);
    expect(replanStepLimit(MAX_TOTAL_STEPS)).toBe(0);
    const base = getScriptedPlan('show-me');
    const plan = {
      ...base,
      steps: Array.from({ length: MAX_REPLAN_STEPS + 2 }, (_, index) => ({
        ...base.steps[0],
        id: `step-${index}`,
        label: `Step ${index + 1}`
      }))
    };
    expect(plan.steps.length).toBeGreaterThan(MAX_REPLAN_STEPS);
    expect(boundReplanPlan(plan, 0).steps).toHaveLength(MAX_REPLAN_STEPS);
    expect(boundReplanPlan(plan, MAX_TOTAL_STEPS - 1).steps).toHaveLength(1);
    expect(boundReplanPlan(plan, MAX_TOTAL_STEPS).steps).toHaveLength(0);
    const small = getScriptedPlan('show-me');
    expect(boundReplanPlan(small, 0)).toBe(small);
  });
});
