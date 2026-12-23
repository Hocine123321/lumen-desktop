import type { Plan, ReplanContext } from './types';

export const MAX_REPLANS = 2;
export const MAX_REPLAN_STEPS = 4;
export const MAX_TOTAL_STEPS = 12;
export const MAX_RESOLUTION_RETRIES = 2;

export interface LoopBudget {
  replans: number;
  totalSteps: number;
}

export function canReplan(budget: LoopBudget): boolean {
  return budget.replans < MAX_REPLANS && budget.totalSteps < MAX_TOTAL_STEPS;
}

export type FailureKind = 'resolution' | 'verification' | 'driver' | 'changed' | 'fatal';

export interface FailureDecisionInput {
  kind: FailureKind;
  executed: boolean;
  budget: LoopBudget;
}

export type FailureDecision = 'replan' | 'error';

export function decideAfterFailure(input: FailureDecisionInput): FailureDecision {
  if (input.kind === 'fatal') return 'error';
  if (!canReplan(input.budget)) return 'error';
  if (input.kind === 'resolution') return 'replan';
  if (input.kind === 'verification') return input.executed ? 'replan' : 'replan';
  if (input.kind === 'driver') return 'replan';
  return 'replan';
}

export function unexpectedScreenChange(
  baselineSequence: number,
  currentSequence: number
): boolean {
  return currentSequence > baselineSequence;
}

export function replanContextFor(input: {
  userRequest: string;
  plan: Plan;
  completed: Array<{ label: string; detail: string }>;
  failedStep?: { label: string; detail: string };
  reason: string;
  replanCount: number;
}): ReplanContext {
  return {
    userRequest: input.userRequest,
    planTitle: input.plan.title,
    completed: input.completed,
    failedStep: input.failedStep,
    reason: input.reason,
    replanCount: input.replanCount,
    maxReplans: MAX_REPLANS,
    maxSteps: MAX_REPLAN_STEPS
  };
}

export function remainingStepBudget(totalSteps: number): number {
  return Math.max(0, MAX_TOTAL_STEPS - totalSteps);
}

export function replanStepLimit(totalSteps: number): number {
  return Math.min(MAX_REPLAN_STEPS, remainingStepBudget(totalSteps));
}

export function boundReplanPlan(plan: Plan, totalSteps: number): Plan {
  const limit = replanStepLimit(totalSteps);
  if (plan.steps.length <= limit) return plan;
  return { ...plan, steps: plan.steps.slice(0, Math.max(0, limit)) };
}

export function scriptedReplanSteps(plan: Plan, completedLabels: string[]): Plan {
  const completed = new Set(completedLabels);
  const remaining = plan.steps.filter((step) => !completed.has(step.label));
  if (remaining.length > 0) {
    return { ...plan, steps: remaining.slice(0, MAX_REPLAN_STEPS) };
  }
  return {
    ...plan,
    title: `${plan.title} (complete)`,
    summary: 'No scripted steps remain; confirming completion.',
    steps: [
      {
        id: `${plan.id}-wait`,
        kind: 'wait',
        label: 'Confirm completion',
        amount: 1,
        verification: { kind: 'changed', timeoutMs: 1200 }
      }
    ]
  };
}
