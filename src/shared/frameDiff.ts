import type { Rect } from './types';

export interface FrameGrid {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface FrameDiffOptions {
  cellThreshold?: number;
  significantRatio?: number;
  maxRegions?: number;
}

export interface FrameDiffResult {
  ratio: number;
  changedCells: number;
  totalCells: number;
  significant: boolean;
  regions: Rect[];
}

export const DEFAULT_CELL_THRESHOLD = 24;
export const DEFAULT_SIGNIFICANT_RATIO = 0.02;

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Downsample an RGBA frame into a small luminance grid. Cells straddling the
 * right/bottom edge average only the pixels they contain.
 */
export function buildFrameGrid(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  gridWidth: number,
  gridHeight: number
): FrameGrid {
  const gw = Math.max(1, Math.min(256, Math.round(gridWidth)));
  const gh = Math.max(1, Math.min(256, Math.round(gridHeight)));
  const data = new Uint8Array(gw * gh);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { width: gw, height: gh, data };
  }
  for (let gy = 0; gy < gh; gy += 1) {
    const y0 = Math.floor((gy * height) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / gh));
    for (let gx = 0; gx < gw; gx += 1) {
      const x0 = Math.floor((gx * width) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / gw));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < Math.min(height, y1); y += 1) {
        const row = y * width;
        for (let x = x0; x < Math.min(width, x1); x += 1) {
          const offset = (row + x) * 4;
          const r = rgba[offset];
          const g = rgba[offset + 1];
          const b = rgba[offset + 2];
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          count += 1;
        }
      }
      data[gy * gw + gx] = count > 0 ? clampByte(sum / count) : 0;
    }
  }
  return { width: gw, height: gh, data };
}

function changedCellsGrid(
  previous: FrameGrid,
  next: FrameGrid,
  threshold: number
): { flags: Uint8Array; changed: number } {
  const flags = new Uint8Array(next.width * next.height);
  const total = next.width * next.height;
  if (
    previous.width !== next.width ||
    previous.height !== next.height ||
    previous.data.length !== next.data.length
  ) {
    flags.fill(1);
    return { flags, changed: total };
  }
  let changed = 0;
  for (let i = 0; i < total; i += 1) {
    if (Math.abs(previous.data[i] - next.data[i]) >= threshold) {
      flags[i] = 1;
      changed += 1;
    }
  }
  return { flags, changed };
}

function connectedRegions(flags: Uint8Array, width: number, height: number): Rect[] {
  const seen = new Uint8Array(flags.length);
  const regions: Rect[] = [];
  const stack: number[] = [];
  for (let start = 0; start < flags.length; start += 1) {
    if (!flags[start] || seen[start]) continue;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const index = stack.pop() as number;
      const x = index % width;
      const y = Math.floor(index / width);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const neighbors = [
        x > 0 ? index - 1 : -1,
        x + 1 < width ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y + 1 < height ? index + width : -1
      ];
      for (const next of neighbors) {
        if (next >= 0 && flags[next] && !seen[next]) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    regions.push({
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1
    });
  }
  regions.sort((a, b) => b.width * b.height - a.width * a.height);
  return regions;
}

export function diffFrameGrids(
  previous: FrameGrid | null,
  next: FrameGrid,
  options: FrameDiffOptions = {}
): FrameDiffResult {
  const threshold = options.cellThreshold ?? DEFAULT_CELL_THRESHOLD;
  const significantRatio = options.significantRatio ?? DEFAULT_SIGNIFICANT_RATIO;
  const maxRegions = Math.max(1, options.maxRegions ?? 8);
  const total = next.width * next.height;
  if (!previous || total <= 0) {
    return {
      ratio: 0,
      changedCells: 0,
      totalCells: total,
      significant: false,
      regions: []
    };
  }
  const { flags, changed } = changedCellsGrid(previous, next, threshold);
  const ratio = total > 0 ? changed / total : 0;
  return {
    ratio,
    changedCells: changed,
    totalCells: total,
    significant: ratio >= significantRatio,
    regions: connectedRegions(flags, next.width, next.height).slice(0, maxRegions)
  };
}

export function regionOverlapsGridRegion(
  screenRect: Rect,
  display: Rect,
  grid: { width: number; height: number },
  changed: Rect
): boolean {
  if (display.width <= 0 || display.height <= 0) return false;
  const gx = ((screenRect.x - display.x) / display.width) * grid.width;
  const gy = ((screenRect.y - display.y) / display.height) * grid.height;
  const gw = (screenRect.width / display.width) * grid.width;
  const gh = (screenRect.height / display.height) * grid.height;
  const left = Math.max(gx, changed.x);
  const right = Math.min(gx + gw, changed.x + changed.width);
  const top = Math.max(gy, changed.y);
  const bottom = Math.min(gy + gh, changed.y + changed.height);
  return right > left && bottom > top;
}
