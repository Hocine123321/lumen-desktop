import { desktopCapturer, screen } from 'electron';
import type { DesktopWindow, Rect } from '../shared/types';
import { runXdotool } from './driver/xdotool';

export interface Screenshot {
  image: Electron.NativeImage;
  width: number;
  height: number;
}

const CAPTURE_TIMEOUT_MS = 6000;

function withCaptureTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('The screen capture request timed out.')),
      CAPTURE_TIMEOUT_MS
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function captureScreenshot(): Promise<Screenshot> {
  const display = screen.getPrimaryDisplay();
  const bounds = display.bounds;
  const width = Math.max(1, Math.round(bounds.width));
  const height = Math.max(1, Math.round(bounds.height));
  const attempts: Array<{ width: number; height: number }> = [
    { width, height },
    { width: Math.min(width, 1280), height: Math.min(height, 720) },
    { width: Math.min(width, 960), height: Math.min(height, 540) }
  ];
  for (const size of attempts) {
    const sources = await withCaptureTimeout(
      desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: size
      })
    );
    const source =
      sources.find((entry) => entry.display_id === String(display.id)) ?? sources[0];
    if (source && !source.thumbnail.isEmpty()) {
      const actual = source.thumbnail.getSize();
      return { image: source.thumbnail, width: actual.width, height: actual.height };
    }
  }
  throw new Error('No X11 screen source is available for capture.');
}

function parseGeometry(output: string): Rect | null {
  const values: Record<string, number> = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Z]+)=(-?\d+)$/);
    if (match) values[match[1]] = Number(match[2]);
  }
  if (
    typeof values.X !== 'number' ||
    typeof values.Y !== 'number' ||
    typeof values.WIDTH !== 'number' ||
    typeof values.HEIGHT !== 'number'
  ) {
    return null;
  }
  return { x: values.X, y: values.Y, width: values.WIDTH, height: values.HEIGHT };
}

export async function getActiveWindow(): Promise<DesktopWindow | null> {
  if (!process.env.DISPLAY) return null;
  try {
    const id = (await runXdotool(['getactivewindow'])).trim();
    if (!id) return null;
    const [pidText, title, windowClass, geometry] = await Promise.all([
      runXdotool(['getwindowpid', id]).catch(() => ''),
      runXdotool(['getwindowname', id]).catch(() => ''),
      runXdotool(['getwindowclassname', id]).catch(() => ''),
      runXdotool(['getwindowgeometry', '--shell', id]).catch(() => '')
    ]);
    const bounds = parseGeometry(geometry);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
    const pid = Number.parseInt(pidText.trim(), 10);
    return {
      id,
      pid: Number.isFinite(pid) ? pid : null,
      title: title.trim() || 'Untitled window',
      app: windowClass.trim() || 'Unknown app',
      bounds
    };
  } catch {
    return null;
  }
}

export function imageDifference(before: Electron.NativeImage, after: Electron.NativeImage): number {
  const a = before.toBitmap();
  const b = after.toBitmap();
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 1;
  let samples = 0;
  let changed = 0;
  for (let offset = 0; offset + 3 < a.length; offset += 16) {
    samples += 1;
    if (
      Math.abs(a[offset] - b[offset]) > 14 ||
      Math.abs(a[offset + 1] - b[offset + 1]) > 14 ||
      Math.abs(a[offset + 2] - b[offset + 2]) > 14
    ) {
      changed += 1;
    }
  }
  return samples === 0 ? 0 : changed / samples;
}
