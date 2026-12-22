import { screen } from 'electron';
import type { DesktopObservation, DesktopWindow, Rect, ResolvedTarget } from '../shared/types';
import { normalizeText, truncate } from '../shared/targets';
import { observeAccessibility } from './accessibility';
import { captureScreenshot, getActiveWindow } from './desktop';
import { ocrImage } from './ocr';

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
  if (shotOutcome.ok && ocrResult.targets.length > 0) {
    const shot = shotOutcome.shot;
    const scaleX = display.width / Math.max(1, shot.width);
    const scaleY = display.height / Math.max(1, shot.height);
    const mapped: ResolvedTarget[] = [];
    for (const target of ocrResult.targets) {
      const bounds: Rect = {
        x: Math.round(display.x + target.bounds.x * scaleX),
        y: Math.round(display.y + target.bounds.y * scaleY),
        width: Math.max(1, Math.round(target.bounds.width * scaleX)),
        height: Math.max(1, Math.round(target.bounds.height * scaleY))
      };
      if (bounds.width < 2 || bounds.height < 2) continue;
      const mappedTarget: ResolvedTarget = { ...target, bounds };
      if (options.excludeRect && centerInside(mappedTarget.bounds, options.excludeRect)) continue;
      if (duplicatesAccessibilityTarget(mappedTarget, accessibility.targets)) continue;
      mapped.push(mappedTarget);
    }
    ocrTargets = mapped.slice(0, 30);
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
    ocr: shotOutcome.ok ? ocrResult.status : 'unavailable',
    notice: notices.length > 0 ? notices.join(' · ') : undefined
  };
  cache = { at: Date.now(), observation };
  return observation;
}
