import { describe, expect, it } from 'vitest';
import {
  getScriptedPlan,
  getScriptedPlanForRequest,
  SCENARIOS
} from '../../src/shared/scriptedProvider';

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

  it('returns a semantic scratch typing plan with verification', () => {
    const plan = getScriptedPlan('type-note');
    expect(plan.steps[0].kind).toBe('type');
    expect(plan.steps[0].target).toEqual({
      role: 'textField',
      label: 'Scratch field',
      app: 'Lumen'
    });
    expect(plan.steps[0].text).toBe('Hello from Lumen');
    expect(plan.steps[0].verification).toMatchObject({
      kind: 'targetText',
      text: 'Hello from Lumen'
    });
  });

  it('requires approval for send and delete plans', () => {
    expect(getScriptedPlan('approval').steps[0].requiresApproval).toBe(true);
    expect(getScriptedPlan('prompt-injection').steps[0].requiresApproval).toBe(true);
  });

  it('turns requests into semantic plans', () => {
    expect(getScriptedPlanForRequest('Click OK').steps[0]).toMatchObject({
      kind: 'click',
      target: { role: 'button', label: 'OK' }
    });
    expect(getScriptedPlanForRequest('Send the prepared message').steps[0]).toMatchObject({
      kind: 'send',
      requiresApproval: true,
      target: { role: 'button', label: 'Send' }
    });
    expect(getScriptedPlanForRequest('Delete the selected item').steps[0]).toMatchObject({
      kind: 'delete',
      requiresApproval: true,
      target: { role: 'button', label: 'Delete' }
    });
    expect(getScriptedPlanForRequest('Type "hello there"').steps[0]).toMatchObject({
      kind: 'type',
      text: 'hello there',
      target: { role: 'textField', label: 'Scratch field', app: 'Lumen' }
    });
    expect(getScriptedPlanForRequest('What is on screen?').title).toBe('Show me where to click');
  });
});
