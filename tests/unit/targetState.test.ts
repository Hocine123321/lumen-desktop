import { describe, expect, it } from 'vitest';
import { checkTargetState } from '../../src/shared/targetState';
import type { ResolvedTarget } from '../../src/shared/types';

const base: ResolvedTarget = {
  role: 'button',
  label: 'OK',
  bounds: { x: 10, y: 10, width: 60, height: 24 },
  source: 'accessibility',
  confidence: 0.9,
  enabled: true
};

describe('target state verification', () => {
  it('checks presence and absence', () => {
    expect(checkTargetState('present', base).ok).toBe(true);
    expect(checkTargetState('present', null).ok).toBe(false);
    expect(checkTargetState('absent', null).ok).toBe(true);
    expect(checkTargetState('absent', base).ok).toBe(false);
  });

  it('checks enabled and disabled states', () => {
    expect(checkTargetState('enabled', base).ok).toBe(true);
    expect(checkTargetState('disabled', base).ok).toBe(false);
    expect(checkTargetState('disabled', { ...base, enabled: false }).ok).toBe(true);
    expect(checkTargetState('enabled', { ...base, enabled: false }).ok).toBe(false);
    expect(checkTargetState('disabled', null).ok).toBe(false);
    expect(checkTargetState('enabled', null).ok).toBe(false);
  });

  it('checks focused and checked states', () => {
    expect(checkTargetState('focused', base).ok).toBe(false);
    expect(checkTargetState('focused', { ...base, focused: true }).ok).toBe(true);
    expect(checkTargetState('checked', { ...base, checked: true }).ok).toBe(true);
    expect(checkTargetState('checked', { ...base, checked: false }).ok).toBe(false);
    expect(checkTargetState('unchecked', { ...base, checked: false }).ok).toBe(true);
    expect(checkTargetState('unchecked', { ...base, checked: true }).ok).toBe(false);
  });
});
