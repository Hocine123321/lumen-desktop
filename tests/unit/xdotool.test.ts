import { describe, expect, it } from 'vitest';
import { buildXdotoolArgs } from '../../src/main/driver/xdotool';

describe('xdotool command builder', () => {
  it('builds move, click, type, key, and scroll commands', () => {
    expect(buildXdotoolArgs({ type: 'move', x: 10, y: 20 })).toEqual(['mousemove', '10', '20']);
    expect(buildXdotoolArgs({ type: 'click', x: 10, y: 20, button: 'left' })).toEqual([
      'mousemove',
      '10',
      '20',
      'click',
      '1'
    ]);
    expect(buildXdotoolArgs({ type: 'type', text: 'hello' })).toEqual([
      'type',
      '--delay',
      '20',
      '--',
      'hello'
    ]);
    expect(buildXdotoolArgs({ type: 'key', key: 'Return' })).toEqual(['key', '--', 'Return']);
    expect(buildXdotoolArgs({ type: 'scroll', amount: 2 })).toEqual([
      'click',
      '--repeat',
      '2',
      '5'
    ]);
    expect(buildXdotoolArgs({ type: 'scroll', amount: -3 })).toEqual([
      'click',
      '--repeat',
      '3',
      '4'
    ]);
  });
});
