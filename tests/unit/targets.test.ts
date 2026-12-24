import { describe, expect, it } from 'vitest';
import {
  describeAction,
  describeTarget,
  describeVerification,
  isOwnWindowTarget,
  isScratchTarget,
  matchesOwnWindowTitle,
  normalizeText,
  sourceLabel,
  truncate
} from '../../src/shared/targets';

describe('shared target helpers', () => {
  it('normalizes text for matching', () => {
    expect(normalizeText('  Save   Changes! ')).toBe('save changes');
    expect(normalizeText('Señal 42')).toBe('señal 42');
    expect(normalizeText('   ')).toBe('');
  });

  it('recognizes the Lumen scratch field target', () => {
    expect(isScratchTarget({ role: 'textField', label: 'Scratch field', app: 'Lumen' })).toBe(true);
    expect(isScratchTarget({ label: 'scratch field' })).toBe(true);
    expect(isScratchTarget({ role: 'button', label: 'Scratch field', app: 'Lumen' })).toBe(false);
    expect(isScratchTarget({ role: 'textField', label: 'Scratch field', app: 'Other' })).toBe(false);
    expect(isScratchTarget({ label: 'Send' })).toBe(false);
    expect(isScratchTarget(undefined)).toBe(false);
  });

  it('describes targets, actions, and verification', () => {
    expect(describeTarget({ role: 'button', label: 'OK', app: 'Xmessage' })).toContain('button "OK"');
    expect(describeTarget(undefined)).toBe('no target');
    expect(
      describeAction({ id: '1', kind: 'send', label: 'Send' })
    ).toBe('send (press Return)');
    expect(describeAction({ id: '2', kind: 'type', label: 'Type', text: 'hello' })).toContain(
      'hello'
    );
    expect(
      describeAction({
        id: '3',
        kind: 'focus',
        label: 'Focus',
        target: { role: 'window', label: 'Chrome', app: 'chrome' }
      })
    ).toContain('focus window "Chrome"');
    expect(describeVerification({ kind: 'changed' })).toBe('screen changes');
    expect(
      describeVerification({ kind: 'targetText', text: 'hello' })
    ).toContain('target text "hello" appears');
    expect(sourceLabel('ocr')).toBe('OCR');
    expect(sourceLabel('accessibility')).toBe('accessibility');
    expect(sourceLabel('vision')).toBe('vision');
    expect(truncate('abcdef', 5)).toBe('ab...');
  });

  it('recognizes Lumen own window titles without hiding similar app windows', () => {
    const ownTitles = ['Lumen', 'Lumen — desktop control', 'Lumen capture worker'];
    expect(matchesOwnWindowTitle('Lumen — desktop control', ownTitles)).toBe(true);
    expect(matchesOwnWindowTitle('lumen capture worker', ownTitles)).toBe(true);
    expect(matchesOwnWindowTitle('Lumen', ownTitles)).toBe(true);
    expect(matchesOwnWindowTitle('Lumen Wayland target', ownTitles)).toBe(false);
    expect(matchesOwnWindowTitle('Lumen AT-SPI target', ownTitles)).toBe(false);
    expect(matchesOwnWindowTitle(undefined, ownTitles)).toBe(false);
    const bounds = { x: 0, y: 0, width: 100, height: 40 };
    expect(
      isOwnWindowTarget(
        {
          role: 'button',
          label: 'Session',
          app: 'Lumen',
          window: 'Lumen — desktop control',
          bounds,
          source: 'accessibility',
          confidence: 0.9
        },
        ownTitles
      )
    ).toBe(true);
    expect(
      isOwnWindowTarget(
        {
          role: 'window',
          label: 'Lumen capture worker',
          bounds,
          source: 'accessibility',
          confidence: 0.9
        },
        ownTitles
      )
    ).toBe(true);
    expect(
      isOwnWindowTarget(
        {
          role: 'button',
          label: 'OK',
          app: 'lumen-wayland-target',
          window: 'Lumen Wayland target',
          bounds,
          source: 'accessibility',
          confidence: 0.9
        },
        ownTitles
      )
    ).toBe(false);
  });
});
