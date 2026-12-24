import { describe, expect, it } from 'vitest';
import { buildUiGraph, targetStableId } from '../../src/shared/uiGraph';
import type { ResolvedTarget } from '../../src/shared/types';

function target(overrides: Partial<ResolvedTarget> & Pick<ResolvedTarget, 'label'>): ResolvedTarget {
  return {
    role: 'button',
    bounds: { x: 20, y: 20, width: 80, height: 30 },
    source: 'accessibility',
    confidence: 0.9,
    app: 'Editor',
    window: 'Editor',
    ...overrides
  };
}

const activeWindow = {
  id: 'win-1',
  pid: 42,
  title: 'Editor',
  app: 'Editor',
  bounds: { x: 0, y: 0, width: 800, height: 600 }
};

const scratch = target({
  role: 'textField',
  label: 'Scratch field',
  app: 'Lumen',
  window: 'Lumen',
  bounds: { x: 600, y: 400, width: 200, height: 60 },
  confidence: 1
});

describe('ui graph builder', () => {
  it('keeps the scratch field first, then active-window accessibility targets', () => {
    const outside = target({ label: 'Outside', app: 'Terminal', bounds: { x: 900, y: 20, width: 90, height: 30 } });
    const inside = target({ label: 'Save', bounds: { x: 60, y: 60, width: 80, height: 30 } });
    const graph = buildUiGraph({
      accessibility: [outside, inside],
      ocr: [],
      activeWindow,
      scratch,
      display: { x: 0, y: 0, width: 1920, height: 1080 }
    });
    expect(graph[0].label).toBe('Scratch field');
    expect(graph[1].label).toBe('Save');
    expect(graph[2].label).toBe('Outside');
    expect(graph.every((entry) => Boolean(entry.id))).toBe(true);
  });

  it('de-duplicates OCR lines that overlap an accessibility target', () => {
    const ax = target({ label: 'OK', bounds: { x: 100, y: 100, width: 80, height: 30 } });
    const duplicate = target({
      label: 'OK',
      role: 'text',
      source: 'ocr',
      confidence: 0.95,
      bounds: { x: 102, y: 101, width: 78, height: 28 }
    });
    const graph = buildUiGraph({
      accessibility: [ax],
      ocr: [duplicate],
      activeWindow,
      scratch
    });
    expect(graph.filter((entry) => entry.label === 'OK')).toHaveLength(1);
    expect(graph.find((entry) => entry.label === 'OK')?.source).toBe('accessibility');
  });

  it('de-duplicates vision candidates against earlier sources', () => {
    const ax = target({ label: 'Send', bounds: { x: 200, y: 200, width: 80, height: 30 } });
    const vision = target({
      label: 'Send',
      source: 'vision',
      confidence: 0.8,
      bounds: { x: 202, y: 201, width: 78, height: 29 }
    });
    const graph = buildUiGraph({
      accessibility: [ax],
      ocr: [],
      vision: [vision],
      activeWindow,
      scratch
    });
    expect(graph.filter((entry) => entry.label === 'Send')).toHaveLength(1);
  });

  it('filters OCR targets hidden behind the Lumen window and keeps stable ids', () => {
    const hidden = target({
      label: 'Behind',
      role: 'text',
      source: 'ocr',
      bounds: { x: 650, y: 430, width: 90, height: 20 }
    });
    const input = {
      accessibility: [],
      ocr: [hidden],
      activeWindow,
      scratch,
      excludeRect: { x: 600, y: 400, width: 280, height: 100 }
    };
    const first = buildUiGraph(input);
    const second = buildUiGraph(input);
    expect(first.some((entry) => entry.label === 'Behind')).toBe(false);
    expect(first.map((entry) => entry.id)).toEqual(second.map((entry) => entry.id));
  });

  it('keeps accessibility targets that overlap Lumen bounds so other apps stay targetable', () => {
    const hiddenAx = target({
      label: 'Behind App',
      bounds: { x: 650, y: 430, width: 90, height: 20 }
    });
    const visibleAx = target({
      label: 'Visible App',
      bounds: { x: 40, y: 60, width: 90, height: 20 }
    });
    const graph = buildUiGraph({
      accessibility: [hiddenAx, visibleAx],
      ocr: [],
      activeWindow,
      scratch,
      excludeRect: { x: 600, y: 400, width: 280, height: 100 }
    });
    expect(graph.some((entry) => entry.label === 'Behind App')).toBe(true);
    expect(graph.some((entry) => entry.label === 'Visible App')).toBe(true);
    expect(graph.some((entry) => entry.label === 'Scratch field')).toBe(true);
  });

  it('ranks window nodes and interactive controls ahead of plain text', () => {
    const windowNode = target({
      role: 'window',
      label: 'Editor',
      bounds: { x: 0, y: 0, width: 800, height: 600 }
    });
    const button = target({
      role: 'button',
      label: 'Save',
      bounds: { x: 60, y: 60, width: 80, height: 30 }
    });
    const text = target({
      role: 'text',
      label: 'Paragraph',
      bounds: { x: 60, y: 120, width: 200, height: 24 }
    });
    const graph = buildUiGraph({
      accessibility: [text, button, windowNode],
      ocr: [],
      activeWindow,
      scratch
    });
    expect(graph.map((entry) => entry.label)).toEqual([
      'Scratch field',
      'Editor',
      'Save',
      'Paragraph'
    ]);
  });

  it('drops targets outside the primary display', () => {
    const offscreen = target({
      label: 'Offscreen',
      bounds: { x: 2200, y: 20, width: 80, height: 30 }
    });
    const graph = buildUiGraph({
      accessibility: [offscreen],
      ocr: [],
      activeWindow: null,
      scratch,
      display: { x: 0, y: 0, width: 1920, height: 1080 }
    });
    expect(graph.some((entry) => entry.label === 'Offscreen')).toBe(false);
  });

  it('produces different ids for different targets and identical ids for the same target', () => {
    const a = target({ label: 'Save' });
    const b = target({ label: 'Close' });
    expect(targetStableId(a)).not.toBe(targetStableId(b));
    expect(targetStableId(a)).toBe(targetStableId({ ...a }));
  });
});
