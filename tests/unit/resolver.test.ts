import { describe, expect, it } from 'vitest';
import { resolveTargetFromTargets, scoreResolvedTarget } from '../../src/main/resolver';
import type { ResolvedTarget } from '../../src/shared/types';

function makeTarget(overrides: Partial<ResolvedTarget> & Pick<ResolvedTarget, 'label'>): ResolvedTarget {
  return {
    role: 'button',
    bounds: { x: 100, y: 100, width: 80, height: 30 },
    source: 'accessibility',
    confidence: 0.9,
    ...overrides
  };
}

describe('semantic target resolver', () => {
  it('prefers an accessibility target over an OCR duplicate', () => {
    const ax = makeTarget({ label: 'OK', source: 'accessibility' });
    const ocr = makeTarget({
      label: 'OK',
      role: 'text',
      source: 'ocr',
      confidence: 0.95,
      bounds: { x: 100, y: 100, width: 80, height: 30 }
    });
    const resolved = resolveTargetFromTargets({ role: 'button', label: 'OK' }, [ocr, ax]);
    expect(resolved?.source).toBe('accessibility');
    expect(resolved?.label).toBe('OK');
  });

  it('falls back to OCR when accessibility has no match', () => {
    const ax = makeTarget({ label: 'Cancel' });
    const ocr = makeTarget({
      label: 'Send',
      role: 'text',
      source: 'ocr',
      confidence: 0.86,
      bounds: { x: 240, y: 120, width: 52, height: 18 }
    });
    const resolved = resolveTargetFromTargets({ role: 'button', label: 'Send' }, [ax, ocr]);
    expect(resolved?.source).toBe('ocr');
    expect(resolved?.label).toBe('Send');
    expect(resolved?.bounds.x).toBe(240);
  });

  it('falls back to OCR when an accessibility label is in the wrong app', () => {
    const ax = makeTarget({ label: 'OK', app: 'Firefox' });
    const ocr = makeTarget({ label: 'OK', role: 'text', source: 'ocr', bounds: { x: 80, y: 120, width: 24, height: 16 } });
    const resolved = resolveTargetFromTargets({ role: 'button', label: 'OK', app: 'Xmessage' }, [ax, ocr]);
    expect(resolved?.source).toBe('ocr');
    expect(resolved?.bounds.x).toBe(80);
  });

  it('scores exact labels above substring labels', () => {
    const exact = makeTarget({ label: 'Send' });
    const partial = makeTarget({ label: 'Send message' });
    expect(scoreResolvedTarget({ label: 'Send' }, exact)).toBeGreaterThan(
      scoreResolvedTarget({ label: 'Send' }, partial)
    );
    const resolved = resolveTargetFromTargets({ label: 'Send' }, [partial, exact]);
    expect(resolved?.label).toBe('Send');
  });

  it('honours exact matching and index selection', () => {
    const partial = makeTarget({ label: 'Open recent file' });
    expect(resolveTargetFromTargets({ label: 'Open', exact: true }, [partial])).toBeNull();

    const first = makeTarget({ label: 'Open', bounds: { x: 10, y: 10, width: 60, height: 24 } });
    const second = makeTarget({ label: 'Open', bounds: { x: 10, y: 80, width: 60, height: 24 } });
    expect(resolveTargetFromTargets({ label: 'Open', index: 0 }, [first, second])?.bounds.y).toBe(10);
    expect(resolveTargetFromTargets({ label: 'Open', index: 1 }, [first, second])?.bounds.y).toBe(80);
    expect(resolveTargetFromTargets({ label: 'Open', index: 2 }, [first, second])).toBeNull();
  });

  it('supports role-only targets and text fields', () => {
    const button = makeTarget({ label: 'Save', role: 'button' });
    const field = makeTarget({ label: 'Scratch field', role: 'textField' });
    expect(resolveTargetFromTargets({ role: 'button' }, [field, button])?.label).toBe('Save');
    expect(resolveTargetFromTargets({ role: 'textField', text: 'Scratch field' }, [button, field])?.label).toBe(
      'Scratch field'
    );
    expect(resolveTargetFromTargets(undefined, [button])).toBeNull();
    expect(resolveTargetFromTargets({}, [button])).toBeNull();
  });
});
