import { describe, expect, it } from 'vitest';
import { decodeAtspiStates, mapAtspiRole } from '../../src/shared/atspi';

function wordsFor(states: number[]): number[] {
  const words = [0, 0];
  for (const state of states) {
    words[Math.floor(state / 32)] = (words[Math.floor(state / 32)] | (1 << (state % 32))) >>> 0;
  }
  return words;
}

describe('AT-SPI role mapping', () => {
  it('maps common controls to semantic roles', () => {
    expect(mapAtspiRole('push button')).toBe('button');
    expect(mapAtspiRole('entry')).toBe('textField');
    expect(mapAtspiRole('password text')).toBe('textField');
    expect(mapAtspiRole('link')).toBe('link');
    expect(mapAtspiRole('menu item')).toBe('menuItem');
    expect(mapAtspiRole('page tab')).toBe('tab');
    expect(mapAtspiRole('check box')).toBe('checkbox');
    expect(mapAtspiRole('radio button')).toBe('radio');
    expect(mapAtspiRole('list item')).toBe('listItem');
    expect(mapAtspiRole('combo box')).toBe('comboBox');
    expect(mapAtspiRole('scroll bar')).toBe('scrollBar');
    expect(mapAtspiRole('label')).toBe('text');
    expect(mapAtspiRole('frame')).toBe('window');
  });

  it('is case-insensitive and falls back to other', () => {
    expect(mapAtspiRole('  PUSH BUTTON  ')).toBe('button');
    expect(mapAtspiRole('drawing area')).toBe('other');
    expect(mapAtspiRole('')).toBe('other');
  });
});

describe('AT-SPI state bitfield decoding', () => {
  it('decodes the two-word uint32 bitfield GTK sends', () => {
    const states = [8, 21, 24, 25, 30];
    expect(decodeAtspiStates(wordsFor(states))).toEqual(states);
    expect(decodeAtspiStates(wordsFor([1, 25, 30]))).toEqual([1, 25, 30]);
  });

  it('decodes bits in the second word and handles empty replies', () => {
    expect(decodeAtspiStates(wordsFor([33, 47, 63]))).toEqual([33, 47, 63]);
    expect(decodeAtspiStates([0, 0])).toEqual([]);
    expect(decodeAtspiStates([])).toEqual([]);
  });

  it('treats the highest bit as an unsigned state bit', () => {
    expect(decodeAtspiStates([0x80000000, 0])).toEqual([31]);
  });
});
