import { describe, expect, it } from 'vitest';
import { buildYdotoolCommands, ydotoolKeyCode } from '../../src/main/driver/ydotool';

describe('ydotool command builder', () => {
  it('builds move, click, type, key, and wheel commands', () => {
    expect(buildYdotoolCommands({ type: 'move', x: 10.4, y: 20.6 })).toEqual([
      ['mousemove', '--absolute', '-x', '10', '-y', '21']
    ]);
    expect(buildYdotoolCommands({ type: 'click', x: 10, y: 20, button: 'left' })).toEqual([
      ['mousemove', '--absolute', '-x', '10', '-y', '20'],
      ['click', '0xC0']
    ]);
    expect(buildYdotoolCommands({ type: 'click', button: 'right' })).toEqual([['click', '0xC1']]);
    expect(buildYdotoolCommands({ type: 'click', button: 'middle' })).toEqual([['click', '0xC2']]);
    expect(buildYdotoolCommands({ type: 'type', text: 'hello' })).toEqual([
      ['type', '--', 'hello']
    ]);
    expect(buildYdotoolCommands({ type: 'key', key: 'Return' })).toEqual([
      ['key', '28:1', '28:0']
    ]);
    expect(buildYdotoolCommands({ type: 'scroll', amount: 2 })).toEqual([
      ['mousemove', '--wheel', '-x', '0', '-y', '-2']
    ]);
    expect(buildYdotoolCommands({ type: 'scroll', amount: -3 })).toEqual([
      ['mousemove', '--wheel', '-x', '0', '-y', '3']
    ]);
  });

  it('builds modifier combinations in press and release order', () => {
    expect(buildYdotoolCommands({ type: 'key', key: 'ctrl+a' })).toEqual([
      ['key', '29:1', '30:1', '30:0', '29:0']
    ]);
    expect(buildYdotoolCommands({ type: 'key', key: 'NotAKey' })).toEqual([]);
  });

  it('exposes keycodes for common planner keys', () => {
    expect(ydotoolKeyCode('Delete')).toBe(111);
    expect(ydotoolKeyCode('Escape')).toBe(1);
    expect(ydotoolKeyCode('Page_Down')).toBe(109);
    expect(ydotoolKeyCode('unknown')).toBeNull();
  });
});
