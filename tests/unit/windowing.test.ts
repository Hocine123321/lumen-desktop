import { describe, expect, it } from 'vitest';
import {
  chooseBestWindow,
  scoreWindowCandidate,
  windowMatchesFocusTarget,
  type WindowCandidate
} from '../../src/shared/windowing';

function candidate(overrides: Partial<WindowCandidate> & Pick<WindowCandidate, 'id' | 'title'>): WindowCandidate {
  return {
    app: 'firefox',
    pid: 100,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    ...overrides
  };
}

describe('window focus matching', () => {
  it('chooses the matching app window and skips Lumen-owned windows', () => {
    const candidates = [
      candidate({ id: '1', title: 'Lumen', app: 'electron', pid: 1 }),
      candidate({
        id: '2',
        title: 'Inbox - Mozilla Firefox',
        app: 'firefox',
        pid: 100,
        focused: true
      }),
      candidate({ id: '3', title: 'Calendar - Mozilla Firefox', app: 'firefox', pid: 100 })
    ];
    const chosen = chooseBestWindow(
      candidates,
      { app: 'firefox', window: 'Inbox - Mozilla Firefox' },
      new Set([1])
    );
    expect(chosen?.id).toBe('2');
  });

  it('matches truncated or partial window titles and app variants', () => {
    const candidates = [
      candidate({ id: '7', title: 'Settings — System Monitor', app: 'gnome-system-monitor' }),
      candidate({ id: '8', title: 'Terminal', app: 'org.gnome.Terminal' })
    ];
    expect(
      chooseBestWindow(candidates, { window: 'Settings' })?.id
    ).toBe('7');
    expect(
      chooseBestWindow(candidates, { app: 'gnome-system-monitor' })?.id
    ).toBe('7');
    expect(
      chooseBestWindow(candidates, { app: 'org.gnome.Terminal' })?.id
    ).toBe('8');
  });

  it('prefers pid and title matches over windows that only overlap in bounds', () => {
    const candidates = [
      candidate({ id: 'a', title: 'Other window', app: 'other', pid: 500 }),
      candidate({
        id: 'b',
        title: 'Downloads',
        app: 'firefox',
        pid: 100,
        bounds: { x: 10, y: 10, width: 300, height: 200 }
      })
    ];
    const target = {
      app: 'firefox',
      window: 'Downloads',
      pid: 100,
      bounds: { x: 40, y: 40, width: 50, height: 20 }
    };
    expect(scoreWindowCandidate(candidates[1], target)).toBeGreaterThan(
      scoreWindowCandidate(candidates[0], target)
    );
    expect(chooseBestWindow(candidates, target)?.id).toBe('b');
  });

  it('falls back to a window containing the target bounds when no name is available', () => {
    const candidates = [
      candidate({
        id: 'left',
        title: 'Left',
        bounds: { x: 0, y: 0, width: 400, height: 600 }
      }),
      candidate({
        id: 'right',
        title: 'Right',
        bounds: { x: 420, y: 0, width: 500, height: 600 }
      })
    ];
    expect(
      chooseBestWindow(candidates, { bounds: { x: 600, y: 100, width: 40, height: 20 } })?.id
    ).toBe('right');
  });

  it('reports whether a window is already the focus target', () => {
    const window = candidate({ id: '1', title: 'Inbox - Mozilla Firefox', app: 'firefox', pid: 100 });
    expect(windowMatchesFocusTarget(window, { window: 'Inbox', app: 'firefox' })).toBe(true);
    expect(windowMatchesFocusTarget(window, { app: 'firefox' })).toBe(true);
    expect(windowMatchesFocusTarget(window, { window: 'Calendar', app: 'firefox' })).toBe(false);
    expect(windowMatchesFocusTarget(window, { window: 'Lumen' }, new Set([100]))).toBe(false);
  });
});
