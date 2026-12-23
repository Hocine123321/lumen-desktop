import { describe, expect, it } from 'vitest';
import {
  buildFrameGrid,
  diffFrameGrids,
  regionOverlapsGridRegion
} from '../../src/shared/frameDiff';

function solidFrame(
  width: number,
  height: number,
  rgb: [number, number, number]
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return data;
}

function withRegion(
  width: number,
  height: number,
  base: [number, number, number],
  region: { x: number; y: number; w: number; h: number },
  rgb: [number, number, number]
): Uint8Array {
  const data = solidFrame(width, height, base);
  for (let y = region.y; y < region.y + region.h; y += 1) {
    for (let x = region.x; x < region.x + region.w; x += 1) {
      const offset = (y * width + x) * 4;
      data[offset] = rgb[0];
      data[offset + 1] = rgb[1];
      data[offset + 2] = rgb[2];
    }
  }
  return data;
}

describe('frame diff grid', () => {
  it('builds luminance grids from RGBA frames', () => {
    const grid = buildFrameGrid(solidFrame(8, 8, [255, 255, 255]), 8, 8, 4, 4);
    expect(grid.width).toBe(4);
    expect(grid.height).toBe(4);
    expect(Array.from(grid.data)).toEqual(new Array(16).fill(255));
    const black = buildFrameGrid(solidFrame(8, 8, [0, 0, 0]), 8, 8, 4, 4);
    expect(Array.from(black.data)).toEqual(new Array(16).fill(0));
  });

  it('returns no change for identical grids and a full change for a different grid', () => {
    const first = buildFrameGrid(solidFrame(8, 8, [255, 255, 255]), 8, 8, 4, 4);
    const second = buildFrameGrid(solidFrame(8, 8, [255, 255, 255]), 8, 8, 4, 4);
    const unchanged = diffFrameGrids(first, second);
    expect(unchanged.ratio).toBe(0);
    expect(unchanged.significant).toBe(false);
    expect(unchanged.regions).toEqual([]);

    const changed = diffFrameGrids(
      first,
      buildFrameGrid(solidFrame(8, 8, [0, 0, 0]), 8, 8, 4, 4)
    );
    expect(changed.ratio).toBe(1);
    expect(changed.significant).toBe(true);
    expect(changed.regions).toEqual([{ x: 0, y: 0, width: 4, height: 4 }]);
  });

  it('detects a significant changed region and merges changed cells', () => {
    const base = buildFrameGrid(solidFrame(16, 16, [10, 10, 10]), 16, 16, 8, 8);
    const frame = withRegion(16, 16, [10, 10, 10], { x: 2, y: 2, w: 4, h: 2 }, [240, 240, 240]);
    const changed = diffFrameGrids(base, buildFrameGrid(frame, 16, 16, 8, 8));
    expect(changed.significant).toBe(true);
    expect(changed.regions[0]).toEqual({ x: 1, y: 1, width: 2, height: 1 });
  });

  it('treats the first frame as a baseline without a significant change', () => {
    const first = buildFrameGrid(solidFrame(8, 8, [255, 255, 255]), 8, 8, 4, 4);
    const initial = diffFrameGrids(null, first);
    expect(initial.significant).toBe(false);
    expect(initial.ratio).toBe(0);
  });

  it('ignores changes below the cell threshold', () => {
    const base = buildFrameGrid(solidFrame(8, 8, [100, 100, 100]), 8, 8, 4, 4);
    const subtle = buildFrameGrid(solidFrame(8, 8, [108, 108, 108]), 8, 8, 4, 4);
    expect(diffFrameGrids(base, subtle).significant).toBe(false);
  });

  it('checks screen-region overlap against grid regions', () => {
    const display = { x: 0, y: 0, width: 100, height: 100 };
    const grid = { width: 10, height: 10 };
    expect(
      regionOverlapsGridRegion({ x: 45, y: 45, width: 10, height: 10 }, display, grid, {
        x: 4,
        y: 4,
        width: 2,
        height: 2
      })
    ).toBe(true);
    expect(
      regionOverlapsGridRegion({ x: 0, y: 0, width: 10, height: 10 }, display, grid, {
        x: 4,
        y: 4,
        width: 2,
        height: 2
      })
    ).toBe(false);
  });
});
