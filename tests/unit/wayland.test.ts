import { describe, expect, it } from 'vitest';
import {
  alignWaylandTargets,
  alignWaylandTargetsToOcr,
  parseSwayWindows
} from '../../src/shared/wayland';
import type { ResolvedTarget } from '../../src/shared/types';

const sampleTree = {
  type: 'root',
  nodes: [
    {
      type: 'output',
      nodes: [
        {
          type: 'workspace',
          nodes: [
            {
              type: 'con',
              id: 10,
              name: 'Lumen — desktop control',
              app_id: 'electron',
              pid: 4321,
              focused: true,
              visible: true,
              rect: { x: 0, y: 0, width: 640, height: 720 },
              nodes: []
            },
            {
              type: 'con',
              id: 11,
              name: 'Lumen Wayland target',
              app_id: 'lumen-wayland-target.py',
              pid: 2222,
              focused: false,
              visible: true,
              rect: { x: 640, y: 0, width: 640, height: 720 },
              nodes: []
            }
          ]
        }
      ]
    }
  ]
};

function axTarget(
  overrides: Partial<ResolvedTarget> & Pick<ResolvedTarget, 'label'>
): ResolvedTarget {
  return {
    role: 'button',
    bounds: { x: 0, y: 0, width: 20, height: 20 },
    source: 'accessibility',
    confidence: 0.9,
    app: 'lumen-wayland-target.py',
    window: 'Lumen Wayland target',
    ...overrides
  };
}

describe('Wayland compositor geometry', () => {
  it('parses visible window views from a sway tree', () => {
    const windows = parseSwayWindows(sampleTree);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      appId: 'electron',
      pid: 4321,
      title: 'Lumen — desktop control',
      focused: true,
      bounds: { x: 0, y: 0, width: 640, height: 720 }
    });
    expect(windows[1]).toMatchObject({
      appId: 'lumen-wayland-target.py',
      pid: 2222,
      title: 'Lumen Wayland target',
      focused: false,
      bounds: { x: 640, y: 0, width: 640, height: 720 }
    });
  });

  it('skips hidden windows and non-view containers', () => {
    const tree = {
      type: 'root',
      nodes: [
        {
          type: 'con',
          id: 5,
          name: 'Hidden window',
          app_id: 'hidden-app',
          pid: 9,
          visible: false,
          rect: { x: 0, y: 0, width: 300, height: 200 }
        },
        { type: 'con', id: 6, name: 'Container', nodes: [] }
      ]
    };
    expect(parseSwayWindows(tree)).toEqual([]);
    expect(parseSwayWindows(null)).toEqual([]);
  });

  it('offsets window-relative accessibility bounds by the sway window origin', () => {
    const windows = parseSwayWindows(sampleTree);
    const frame = axTarget({
      role: 'window',
      label: 'Lumen Wayland target',
      bounds: { x: 0, y: 0, width: 640, height: 720 }
    });
    const label = axTarget({
      role: 'text',
      label: 'Lumen Wayland target',
      bounds: { x: 24, y: 24, width: 200, height: 20 }
    });
    const button = axTarget({
      label: 'OK',
      bounds: { x: 24, y: 54, width: 592, height: 34 }
    });
    const other = axTarget({
      label: 'Other',
      app: 'other-app',
      window: 'Other window',
      bounds: { x: 10, y: 10, width: 50, height: 20 }
    });
    const ocr: ResolvedTarget = {
      ...axTarget({ label: 'OK', bounds: { x: 664, y: 54, width: 592, height: 34 } }),
      source: 'ocr',
      app: undefined,
      window: undefined
    };
    const aligned = alignWaylandTargets([frame, label, button, other, ocr], windows);
    expect(aligned.find((entry) => entry.role === 'window')?.bounds).toEqual({
      x: 640,
      y: 0,
      width: 640,
      height: 720
    });
    expect(aligned.find((entry) => entry.role === 'text')?.bounds).toEqual({
      x: 664,
      y: 24,
      width: 200,
      height: 20
    });
    expect(aligned.find((entry) => entry.role === 'button' && entry.source === 'accessibility')?.bounds).toEqual({
      x: 664,
      y: 54,
      width: 592,
      height: 34
    });
    expect(aligned.find((entry) => entry.label === 'Other')?.bounds).toEqual({
      x: 10,
      y: 10,
      width: 50,
      height: 20
    });
    expect(aligned.find((entry) => entry.source === 'ocr')?.bounds).toEqual({
      x: 664,
      y: 54,
      width: 592,
      height: 34
    });
  });

  it('leaves targets alone when accessibility already reports screen coordinates', () => {
    const windows = parseSwayWindows(sampleTree);
    const frame = axTarget({
      role: 'window',
      label: 'Lumen Wayland target',
      bounds: { x: 640, y: 0, width: 640, height: 720 }
    });
    const button = axTarget({
      label: 'OK',
      bounds: { x: 664, y: 54, width: 592, height: 34 }
    });
    const aligned = alignWaylandTargets([frame, button], windows);
    expect(aligned.find((entry) => entry.role === 'window')?.bounds).toEqual(frame.bounds);
    expect(aligned.find((entry) => entry.role === 'button')?.bounds).toEqual(button.bounds);
  });

  it('leaves targets alone when no compositor window matches', () => {
    const windows = parseSwayWindows(sampleTree);
    const frame = axTarget({
      role: 'window',
      label: 'Unknown window',
      window: 'Unknown window',
      app: 'unknown-app',
      bounds: { x: 0, y: 0, width: 320, height: 200 }
    });
    const button = axTarget({
      label: 'OK',
      window: 'Unknown window',
      app: 'unknown-app',
      bounds: { x: 24, y: 54, width: 272, height: 34 }
    });
    const aligned = alignWaylandTargets([frame, button], windows);
    expect(aligned.find((entry) => entry.role === 'window')?.bounds).toEqual(frame.bounds);
    expect(aligned.find((entry) => entry.role === 'button')?.bounds).toEqual(button.bounds);
  });

  it('uses the app id to disambiguate duplicate window titles', () => {
    const windows = [
      {
        id: '1',
        appId: 'app-a',
        pid: 1,
        title: 'Untitled',
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        focused: false
      },
      {
        id: '2',
        appId: 'app-b',
        pid: 2,
        title: 'Untitled',
        bounds: { x: 300, y: 0, width: 100, height: 100 },
        focused: true
      }
    ];
    const frame = axTarget({
      role: 'window',
      label: 'Untitled',
      window: 'Untitled',
      app: 'app-b',
      bounds: { x: 0, y: 0, width: 100, height: 100 }
    });
    const button = axTarget({
      label: 'OK',
      window: 'Untitled',
      app: 'app-b',
      bounds: { x: 10, y: 20, width: 80, height: 30 }
    });
    const aligned = alignWaylandTargets([frame, button], windows);
    expect(aligned.find((entry) => entry.role === 'window')?.bounds).toEqual({
      x: 300,
      y: 0,
      width: 100,
      height: 100
    });
    expect(aligned.find((entry) => entry.role === 'button')?.bounds).toEqual({
      x: 310,
      y: 20,
      width: 80,
      height: 30
    });
  });

  it('replaces relative accessibility bounds with unique OCR screen bounds', () => {
    const accessibility = [
      axTarget({
        label: 'OK',
        bounds: { x: 120, y: 80, width: 80, height: 28 }
      })
    ];
    const ocr: ResolvedTarget[] = [
      {
        role: 'text',
        label: 'OK',
        bounds: { x: 620, y: 390, width: 24, height: 16 },
        source: 'ocr',
        confidence: 0.92
      }
    ];
    const aligned = alignWaylandTargetsToOcr(accessibility, ocr);
    expect(aligned[0].bounds).toEqual({ x: 620, y: 390, width: 24, height: 16 });
    expect(aligned[0].label).toBe('OK');
    expect(aligned[0].source).toBe('accessibility');
  });

  it('keeps accessibility bounds when OCR is missing or ambiguous', () => {
    const accessibility = [
      axTarget({
        label: 'Save',
        bounds: { x: 10, y: 20, width: 60, height: 24 }
      })
    ];
    expect(alignWaylandTargetsToOcr(accessibility, [])).toEqual(accessibility);
    const twoMatches: ResolvedTarget[] = [
      {
        role: 'text',
        label: 'Save',
        bounds: { x: 100, y: 100, width: 30, height: 14 },
        source: 'ocr',
        confidence: 0.9
      },
      {
        role: 'text',
        label: 'Save',
        bounds: { x: 300, y: 100, width: 30, height: 14 },
        source: 'ocr',
        confidence: 0.9
      }
    ];
    expect(alignWaylandTargetsToOcr(accessibility, twoMatches)).toEqual(accessibility);
  });
});
