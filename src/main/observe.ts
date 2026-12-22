import { screen } from 'electron';
import type { DesktopObservation, DesktopWindow, Rect, ResolvedTarget } from '../shared/types';
import { normalizeText, truncate } from '../shared/targets';
import { observeAccessibility } from './accessibility';
import { captureScreenshot, getActiveWindow } from './desktop';
import { ocrCrop, ocrImage } from './ocr';

const CACHE_MS = 900;
const FIXTURE_BOUNDS: Rect = { x: 0, y: 0, width: 960, height: 540 };

let cache: { at: number; observation: DesktopObservation } | null = null;

export function invalidateObservationCache(): void {
  cache = null;
}

export interface ObserveOptions {
  fixture: boolean;
  excludeRect?: Rect | null;
  excludePids?: number[];
}

export function scratchResolvedTarget(bounds: Rect): ResolvedTarget {
  return {
    role: 'textField',
    rawRole: 'scratch field',
    label: 'Scratch field',
    app: 'Lumen',
    window: 'Lumen',
    bounds,
    source: 'accessibility',
    confidence: 1
  };
}

function fixtureObservation(): DesktopObservation {
  return {
    activeWindow: {
      id: 'fixture',
      pid: null,
      title: 'Fixture desktop',
      app: 'Lumen',
      bounds: FIXTURE_BOUNDS
    },
    targets: [scratchResolvedTarget({ x: 640, y: 400, width: 280, height: 84 })],
    accessibility: 'ready',
    ocr: 'ready',
    notice: 'Fixture observation for tests; no real screen was scanned.'
  };
}

function centerInside(bounds: Rect, area: Rect): boolean {
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  return x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height;
}

function overlapRatio(a: Rect, b: Rect): number {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  const intersection = (right - left) * (bottom - top);
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? intersection / smaller : 0;
}

function duplicatesAccessibilityTarget(target: ResolvedTarget, axTargets: ResolvedTarget[]): boolean {
  const label = normalizeText(target.label);
  if (!label) return false;
  return axTargets.some((ax) => {
    if (overlapRatio(target.bounds, ax.bounds) < 0.35) return false;
    const axLabel = normalizeText(ax.label);
    return Boolean(axLabel) && (label === axLabel || label.includes(axLabel) || axLabel.includes(label));
  });
}

function fallbackScratchBounds(display: Rect): Rect {
  return {
    x: display.x + Math.round(display.width * 0.6),
    y: display.y + Math.round(display.height * 0.55),
    width: 280,
    height: 84
  };
}

function screenRectToImageRect(
  area: Rect,
  display: Rect,
  image: { width: number; height: number }
): Rect | null {
  if (
    area.x + area.width <= display.x ||
    area.x >= display.x + display.width ||
    area.y + area.height <= display.y ||
    area.y >= display.y + display.height
  ) {
    return null;
  }
  const scaleX = image.width / Math.max(1, display.width);
  const scaleY = image.height / Math.max(1, display.height);
  const left = Math.max(0, Math.floor((area.x - display.x) * scaleX));
  const top = Math.max(0, Math.floor((area.y - display.y) * scaleY));
  const right = Math.min(image.width, Math.ceil((area.x + area.width - display.x) * scaleX));
  const bottom = Math.min(image.height, Math.ceil((area.y + area.height - display.y) * scaleY));
  if (right - left < 2 || bottom - top < 2) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export async function observeDesktop(options: ObserveOptions): Promise<DesktopObservation> {
  if (options.fixture) return fixtureObservation();
  if (cache && Date.now() - cache.at <= CACHE_MS) return cache.observation;

  const display = screen.getPrimaryDisplay().bounds;
  const activePromise = getActiveWindow();
  const shotPromise = captureScreenshot().then(
    (shot) => ({ ok: true as const, shot }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const [activeWindow, shotOutcome] = await Promise.all([activePromise, shotPromise]);

  const accessibilityPromise = observeAccessibility({
    excludePids: options.excludePids,
    excludeApps: ['lumen', 'electron'],
    activePid: activeWindow?.pid ?? null,
    timeBudgetMs: 1800,
    maxNodes: 220,
    maxTargets: 30
  });
  const ocrPromise = shotOutcome.ok
    ? ocrImage(shotOutcome.shot.image)
    : Promise.resolve({
        status: 'unavailable' as const,
        targets: [] as ResolvedTarget[],
        notice: 'Screen capture failed; OCR skipped.'
      });
  const [accessibility, ocrResult] = await Promise.all([accessibilityPromise, ocrPromise]);

  const notices: string[] = [];
  if (!shotOutcome.ok) {
    const message = shotOutcome.error instanceof Error ? shotOutcome.error.message : String(shotOutcome.error);
    notices.push(`Screen capture failed: ${truncate(message, 140)}`);
  }
  if (accessibility.notice) notices.push(accessibility.notice);
  if (ocrResult.notice) notices.push(ocrResult.notice);

  let ocrTargets: ResolvedTarget[] = [];
  let ocrStatus: DesktopObservation['ocr'] = shotOutcome.ok
    ? ocrResult.status
    : 'unavailable';
  if (shotOutcome.ok) {
    const shot = shotOutcome.shot;
    const scaleX = display.width / Math.max(1, shot.width);
    const scaleY = display.height / Math.max(1, shot.height);
    const toScreen = (bounds: Rect): Rect => ({
      x: Math.round(display.x + bounds.x * scaleX),
      y: Math.round(display.y + bounds.y * scaleY),
      width: Math.max(1, Math.round(bounds.width * scaleX)),
      height: Math.max(1, Math.round(bounds.height * scaleY))
    });
    const imageSize = shot.image.getSize();

    // OCR the active external window separately when it is a modest-size crop.
    // It isolates dialog controls from the rest of the screen and gives the
    // resolver tighter, higher-quality OCR targets.
    const activeTargets: ResolvedTarget[] = [];
    const active = activeWindow as DesktopWindow | null;
    if (
      active &&
      active.bounds.width >= 8 &&
      active.bounds.height >= 8 &&
      !(options.excludeRect && centerInside(active.bounds, options.excludeRect))
    ) {
      const cropRect = screenRectToImageRect(active.bounds, display, imageSize);
      if (cropRect && cropRect.width * cropRect.height <= shot.width * shot.height * 0.7) {
        const cropResult = await ocrCrop(shot.image, cropRect);
        if (cropResult.status === 'ready') {
          for (const target of cropResult.targets) {
            const bounds = toScreen({
              x: cropRect.x + target.bounds.x,
              y: cropRect.y + target.bounds.y,
              width: target.bounds.width,
              height: target.bounds.height
            });
            if (bounds.width < 2 || bounds.height < 2) continue;
            activeTargets.push({ ...target, bounds });
          }
        }
      }
    }

    const fullTargets: ResolvedTarget[] = [];
    for (const target of ocrResult.targets) {
      const bounds = toScreen(target.bounds);
      if (bounds.width < 2 || bounds.height < 2) continue;
      const mappedTarget: ResolvedTarget = { ...target, bounds };
      if (options.excludeRect && centerInside(mappedTarget.bounds, options.excludeRect)) continue;
      if (duplicatesAccessibilityTarget(mappedTarget, accessibility.targets)) continue;
      if (duplicatesAccessibilityTarget(mappedTarget, activeTargets)) continue;
      fullTargets.push(mappedTarget);
    }
    ocrTargets = [...activeTargets, ...fullTargets].slice(0, 30);
    if (ocrTargets.length > 0) ocrStatus = 'ready';
  }

  const scratchBounds: Rect = options.excludeRect ?? fallbackScratchBounds(display);
  const targets: ResolvedTarget[] = [
    scratchResolvedTarget(scratchBounds),
    ...accessibility.targets,
    ...ocrTargets
  ];

  const observation: DesktopObservation = {
    activeWindow: activeWindow as DesktopWindow | null,
    targets,
    accessibility: accessibility.status,
    ocr: ocrStatus,
    notice: notices.length > 0 ? notices.join(' · ') : undefined
  };
  cache = { at: Date.now(), observation };
  return observation;
}
