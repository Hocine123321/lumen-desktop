import { describe, expect, it } from 'vitest';
import {
  resolveTargetDetailed,
  resolveTargetFromTargets,
  resolveTargetWithVision,
  scoreResolvedTarget,
  type VisionGrounder
} from '../../src/main/resolver';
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

  it('prefers a target inside the active window and honours state signals', () => {
    const activeWindow = {
      id: 'win',
      pid: 10,
      title: 'Editor',
      app: 'Editor',
      bounds: { x: 0, y: 0, width: 800, height: 600 }
    };
    const background = makeTarget({
      label: 'Save',
      app: 'Terminal',
      bounds: { x: 900, y: 20, width: 60, height: 24 }
    });
    const active = makeTarget({
      label: 'Save',
      app: 'Editor',
      bounds: { x: 60, y: 60, width: 60, height: 24 },
      enabled: true,
      focused: true
    });
    const report = resolveTargetDetailed({ role: 'button', label: 'Save' }, [background, active], {
      activeWindow,
      display: { x: 0, y: 0, width: 1920, height: 1080 }
    });
    expect(report.target?.app).toBe('Editor');
    expect(report.confidence).toBeGreaterThan(0.7);
    expect(report.ambiguous).toBe(false);

    const disabled = makeTarget({ label: 'Run', enabled: false });
    const enabled = makeTarget({ label: 'Run', enabled: true });
    expect(
      scoreResolvedTarget({ label: 'Run' }, enabled, { activeWindow }) >
        scoreResolvedTarget({ label: 'Run' }, disabled, { activeWindow })
    ).toBe(true);
  });

  it('reports ambiguity and alternatives when top candidates are close', () => {
    const first = makeTarget({
      label: 'Open',
      bounds: { x: 20, y: 20, width: 70, height: 28 }
    });
    const second = makeTarget({
      label: 'Open',
      bounds: { x: 20, y: 80, width: 70, height: 28 }
    });
    const report = resolveTargetDetailed({ role: 'button', label: 'Open' }, [first, second]);
    expect(report.target).not.toBeNull();
    expect(report.ambiguous).toBe(true);
    expect(report.candidates.length).toBeGreaterThanOrEqual(2);
    expect(report.reason).toContain('Ambiguous');
  });

  it('uses the vision seam only when accessibility and OCR have no match', async () => {
    const button = makeTarget({ label: 'Cancel', bounds: { x: 40, y: 40, width: 70, height: 26 } });
    const grounded = makeTarget({
      label: 'OK',
      role: 'text',
      source: 'vision',
      confidence: 0.8,
      bounds: { x: 200, y: 160, width: 60, height: 24 }
    });
    const grounder: VisionGrounder = {
      name: 'fake-vision',
      locate: async () => [grounded]
    };
    const report = await resolveTargetWithVision(
      { label: 'OK' },
      [button],
      { vision: grounder }
    );
    expect(report.target?.bounds.x).toBe(200);
    expect(report.target?.source).toBe('vision');
    expect(report.candidates[0].id).toBeUndefined();
    const notNeeded: VisionGrounder = {
      name: 'unused-vision',
      locate: async () => {
        throw new Error('should not run');
      }
    };
    const direct = await resolveTargetWithVision(
      { label: 'Cancel' },
      [button],
      { vision: notNeeded }
    );
    expect(direct.target?.label).toBe('Cancel');
  });
});
