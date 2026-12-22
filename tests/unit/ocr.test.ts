import { describe, expect, it } from 'vitest';
import { parseOcrTsv } from '../../src/main/ocr';

const HEADER =
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

function row(
  block: number,
  line: number,
  wordNum: number,
  left: number,
  top: number,
  width: number,
  height: number,
  conf: number,
  text: string
): string {
  return [4, 1, block, 1, line, wordNum, left, top, width, height, conf, text].join('\t');
}

describe('OCR TSV parsing', () => {
  it('splits buttons on the same line when they are far apart', () => {
    const tsv = [
      HEADER,
      row(1, 1, 1, 80, 120, 30, 16, 92, 'Send'),
      row(1, 1, 2, 260, 120, 48, 16, 90, 'Delete'),
      row(1, 1, 3, 480, 120, 22, 16, 95, 'OK')
    ].join('\n');
    const targets = parseOcrTsv(tsv);
    expect(targets.map((target) => target.label)).toEqual(['Send', 'Delete', 'OK']);
    expect(targets.every((target) => target.source === 'ocr')).toBe(true);
    const send = targets.find((target) => target.label === 'Send');
    expect(send?.bounds).toEqual({ x: 80, y: 120, width: 30, height: 16 });
    expect(send?.confidence).toBeCloseTo(0.92, 2);
  });

  it('keeps normally spaced words on one line together and emits word targets too', () => {
    const tsv = [
      HEADER,
      row(2, 1, 1, 100, 200, 40, 16, 91, 'Click'),
      row(2, 1, 2, 146, 200, 22, 16, 93, 'OK')
    ].join('\n');
    const targets = parseOcrTsv(tsv);
    const line = targets.find((target) => target.label === 'Click OK');
    expect(line?.bounds).toEqual({ x: 100, y: 200, width: 68, height: 16 });
    const word = targets.find((target) => target.label === 'OK');
    expect(word?.bounds).toEqual({ x: 146, y: 200, width: 22, height: 16 });
    expect(word?.confidence).toBeCloseTo(0.93, 2);
    expect(targets.map((target) => target.label)).toEqual(['Click OK', 'Click', 'OK']);
  });

  it('drops low-confidence words, tiny segments, and malformed rows', () => {
    const tsv = [
      HEADER,
      row(3, 1, 1, 40, 60, 50, 16, 12, 'Noise'),
      row(3, 1, 2, 120, 60, 10, 16, 90, 'X'),
      row(3, 2, 1, 40, 140, 60, 16, 88, 'Visible'),
      'not-a-tab-row'
    ].join('\n');
    const targets = parseOcrTsv(tsv);
    expect(targets.map((target) => target.label)).toEqual(['Visible']);
  });

  it('returns no targets for empty output', () => {
    expect(parseOcrTsv('')).toEqual([]);
    expect(parseOcrTsv(HEADER)).toEqual([]);
  });

  it('strips button bevel punctuation from OCR labels', () => {
    const tsv = [
      HEADER,
      row(4, 1, 1, 40, 20, 60, 22, 88, '(Send)'),
      row(4, 1, 2, 220, 20, 76, 22, 86, 'Delete)'),
      row(4, 1, 3, 420, 20, 40, 22, 90, '(OK)')
    ].join('\n');
    expect(parseOcrTsv(tsv).map((target) => target.label)).toEqual(['Send', 'Delete', 'OK']);
  });
});
