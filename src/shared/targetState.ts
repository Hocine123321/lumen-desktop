import type { ResolvedTarget, TargetState } from './types';
import { truncate } from './targets';

export interface TargetStateCheck {
  ok: boolean;
  summary: string;
}

export function checkTargetState(
  desired: TargetState,
  target: ResolvedTarget | null
): TargetStateCheck {
  const name = target ? `"${truncate(target.label, 60)}"` : 'target';
  switch (desired) {
    case 'present':
      return target
        ? { ok: true, summary: `${name} is present` }
        : { ok: false, summary: 'target is not present' };
    case 'absent':
      return target
        ? { ok: false, summary: `${name} is still present` }
        : { ok: true, summary: 'target is absent' };
    case 'enabled':
      return target && target.enabled !== false
        ? { ok: true, summary: `${name} is enabled` }
        : { ok: false, summary: 'target is disabled or missing' };
    case 'disabled':
      return target && target.enabled === false
        ? { ok: true, summary: `${name} is disabled` }
        : { ok: false, summary: 'target is enabled or missing' };
    case 'focused':
      return target?.focused === true
        ? { ok: true, summary: `${name} is focused` }
        : { ok: false, summary: 'target is not focused' };
    case 'checked':
      return target?.checked === true
        ? { ok: true, summary: `${name} is checked` }
        : { ok: false, summary: 'target is not checked' };
    case 'unchecked':
      return target?.checked === false
        ? { ok: true, summary: `${name} is unchecked` }
        : { ok: false, summary: 'target is not unchecked' };
    default:
      return { ok: false, summary: 'unknown target state' };
  }
}
