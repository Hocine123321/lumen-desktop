import { describe, expect, it } from 'vitest';
import {
  describeAction,
  describeTarget,
  describeVerification,
  isScratchTarget,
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
});
