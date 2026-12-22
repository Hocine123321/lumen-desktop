import { describe, expect, it } from 'vitest';
import { getScriptedPlan, SCENARIOS } from '../../src/shared/scriptedProvider';

describe('scripted provider', () => {
  it('offers the four demo scenarios', () => {
    expect(SCENARIOS.map((item) => item.id)).toEqual([
      'show-me',
      'type-note',
      'approval',
      'prompt-injection'
    ]);
  });

  it('returns a read-only highlight plan', () => {
    const plan = getScriptedPlan('show-me');
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].kind).toBe('highlight');
    expect(plan.steps[0].requiresApproval).toBe(false);
  });

  it('returns a scratch typing plan', () => {
    const plan = getScriptedPlan('type-note');
    expect(plan.steps[0].kind).toBe('type');
    expect(plan.steps[0].target).toBe('scratch');
    expect(plan.steps[0].text).toBe('Hello from Lumen');
  });

  it('requires approval for send plans', () => {
    expect(getScriptedPlan('approval').steps[0].requiresApproval).toBe(true);
    expect(getScriptedPlan('prompt-injection').steps[0].requiresApproval).toBe(true);
  });
});
