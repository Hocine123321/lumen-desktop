import { describe, expect, it } from 'vitest';
import { mapAtspiRole } from '../../src/shared/atspi';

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
