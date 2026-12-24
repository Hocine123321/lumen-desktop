import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Rect, ResolvedTarget } from '../shared/types';

const execFileAsync = promisify(execFile);

interface OcrResult {
  status: 'ready' | 'unavailable' | 'empty';
  targets: ResolvedTarget[];
  notice?: string;
}

interface OcrWord {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  confidence: number;
}

function clampRect(rect: Rect, width: number, height: number): Rect | null {
  const x = Math.max(0, Math.min(width - 1, Math.round(rect.x)));
  const y = Math.max(0, Math.min(height - 1, Math.round(rect.y)));
  const right = Math.max(x + 1, Math.min(width, Math.round(rect.x + rect.width)));
  const bottom = Math.max(y + 1, Math.min(height, Math.round(rect.y + rect.height)));
  if (right - x < 2 || bottom - y < 2) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function cleanOcrLabel(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[()\[\]{}<>|:;,.!'"]+/, '')
    .replace(/[()\[\]{}<>|:;,.!'"]+$/, '')
    .trim();
}

/**
 * Convert Tesseract TSV word boxes into line targets. Words that sit on the same
 * Tesseract line but are far apart (for example buttons in a dialog) are split
 * into separate targets so each control gets its own clickable rectangle.
 */
export function parseOcrTsv(tsv: string): ResolvedTarget[] {
  const grouped = new Map<string, OcrWord[]>();
  for (const line of tsv.split(/\r?\n/)) {
    if (!line || line.startsWith('level\t')) continue;
    const fields = line.split('\t');
    if (fields.length < 12) continue;
    const confidence = Number.parseFloat(fields[10]);
    const word = fields.slice(11).join('\t').trim();
    if (!word || !Number.isFinite(confidence) || confidence < 30) continue;
    const left = Number.parseInt(fields[6], 10);
    const top = Number.parseInt(fields[7], 10);
    const width = Number.parseInt(fields[8], 10);
    const height = Number.parseInt(fields[9], 10);
    if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
    const key = `${fields[1]}-${fields[2]}-${fields[3]}-${fields[4]}`;
    const existing = grouped.get(key);
    const entry: OcrWord = {
      text: word,
      left,
      top,
      right: left + width,
      bottom: top + height,
      confidence
    };
    if (existing) existing.push(entry);
    else grouped.set(key, [entry]);
  }

  const targets: ResolvedTarget[] = [];
  for (const words of grouped.values()) {
    const sorted = [...words].sort((a, b) => a.left - b.left || a.top - b.top);
    let segment: OcrWord[] = [];
    const flush = (): void => {
      if (segment.length === 0) return;
      const label = cleanOcrLabel(
        segment
          .map((word) => word.text)
          .join(' ')
      );
      // Always emit the line-level target: useful for multi-word labels and
      // phrase verification. For segments containing several words, also emit
      // each word as its own target, so a single button word inside a merged
      // line still has its own tight clickable rectangle.
      if (label.length >= 2) {
        const left = Math.min(...segment.map((word) => word.left));
        const top = Math.min(...segment.map((word) => word.top));
        const right = Math.max(...segment.map((word) => word.right));
        const bottom = Math.max(...segment.map((word) => word.bottom));
        const confidence =
          segment.reduce((sum, word) => sum + word.confidence, 0) / segment.length / 100;
        targets.push({
          role: 'text',
          label,
          bounds: { x: left, y: top, width: right - left, height: bottom - top },
          source: 'ocr',
          confidence: Math.min(1, Math.max(0, confidence))
        });
        if (segment.length > 1) {
          for (const word of segment) {
            const wordLabel = cleanOcrLabel(word.text);
            if (wordLabel.length < 2) continue;
            targets.push({
              role: 'text',
              label: wordLabel,
              bounds: {
                x: word.left,
                y: word.top,
                width: word.right - word.left,
                height: word.bottom - word.top
              },
              source: 'ocr',
              confidence: Math.min(1, Math.max(0, word.confidence / 100))
            });
          }
        }
      }
      segment = [];
    };
    for (const word of sorted) {
      const previous = segment[segment.length - 1];
      if (previous) {
        const heights = segment.map((entry) => entry.bottom - entry.top).sort((a, b) => a - b);
        const medianHeight = heights[Math.floor(heights.length / 2)] || 12;
        const maxGap = Math.max(18, medianHeight * 1.75);
        if (word.left - previous.right > maxGap) flush();
      }
      segment.push(word);
    }
    flush();
  }

  return targets
    .sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)
    .slice(0, 120);
}

export async function ocrImage(image: Electron.NativeImage): Promise<OcrResult> {
  const file = path.join(tmpdir(), `lumen-ocr-${randomUUID()}.png`);
  try {
    const originalSize = image.getSize();
    const pixels = originalSize.width * originalSize.height;
    const upscale = pixels > 0 && pixels <= 1_400_000 ? 1.35 : 1;
    const prepared =
      upscale > 1
        ? image.resize({
            width: Math.max(1, Math.round(originalSize.width * upscale)),
            height: Math.max(1, Math.round(originalSize.height * upscale)),
            quality: 'best'
          })
        : image;
    const preparedSize = prepared.getSize();
    const scaleX = preparedSize.width / Math.max(1, originalSize.width);
    const scaleY = preparedSize.height / Math.max(1, originalSize.height);
    await writeFile(file, prepared.toPNG());
    const { stdout } = await execFileAsync(
      'tesseract',
      [file, 'stdout', '--psm', '11', 'tsv'],
      { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }
    );
    let targets = parseOcrTsv(String(stdout));
    if (scaleX !== 1 || scaleY !== 1) {
      targets = targets.map((target) => ({
        ...target,
        bounds: {
          x: Math.round(target.bounds.x / scaleX),
          y: Math.round(target.bounds.y / scaleY),
          width: Math.max(1, Math.round(target.bounds.width / scaleX)),
          height: Math.max(1, Math.round(target.bounds.height / scaleY))
        }
      }));
    }
    return targets.length > 0
      ? { status: 'ready', targets }
      : { status: 'empty', targets: [], notice: 'OCR found no readable screen text.' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const unavailable = message.includes('ENOENT');
    return {
      status: 'unavailable',
      targets: [],
      notice: unavailable
        ? 'tesseract-ocr is not installed; OCR fallback is unavailable.'
        : `OCR failed: ${message.slice(0, 160)}`
    };
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

export async function ocrCrop(
  image: Electron.NativeImage,
  rect: Rect
): Promise<OcrResult> {
  const size = image.getSize();
  const clamped = clampRect(rect, size.width, size.height);
  if (!clamped) return { status: 'empty', targets: [] };
  const cropped = image.crop(clamped);
  return ocrImage(cropped);
}
