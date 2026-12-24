import { screen } from 'electron';
import type {
  DesktopObservation,
  DesktopWindow,
  Rect,
  ResolvedTarget,
  SemanticTarget
} from '../shared/types';
import { truncate, normalizeText, isOwnWindowTarget, matchesOwnWindowTitle } from '../shared/targets';
import { buildUiGraph } from '../shared/uiGraph';
import { alignWaylandTargets, alignWaylandTargetsToOcr } from '../shared/wayland';
import { observeAccessibility } from './accessibility';
import { captureScreenshot } from './desktop';
import type { CaptureAccess, SnapshotFrame } from './liveCapture';
import { ocrCrop, ocrImage } from './ocr';
import { detectPlatformSession, getPlatformActiveWindow } from './platform';
import { getSwayActiveWindow, getSwayWindows } from './sway';

const CACHE_MS = 250;
const FIXTURE_BOUNDS: Rect = { x: 0, y: 0, width: 960, height: 540 };

let cache: {
  at: number;
  key: string;
  changeSequence: number;
  observation: DesktopObservation;
} | null = null;

export function invalidateObservationCache(): void {
  cache = null;
}

export interface ObserveOptions {
  fixture: boolean;
  excludeRect?: Rect | null;
  excludePids?: number[];
  capture?: CaptureAccess;
  profile?: 'full' | 'fast';
  targetHint?: SemanticTarget | null;
  freshAfter?: number;
  extraTargets?: ResolvedTarget[];
  excludeWindowTitles?: string[];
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
    confidence: 1,
    enabled: true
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

async function currentSnapshot(options: ObserveOptions): Promise<{
  ok: true;
  shot: SnapshotFrame;
} | {
  ok: false;
  error: unknown;
}> {
  try {
    if (options.capture) {
      const shot = options.freshAfter
        ? await options.capture.snapshotAfter(options.freshAfter, 600)
        : await options.capture.snapshot();
      return { ok: true, shot };
    }
    const shot = await captureScreenshot();
    return {
      ok: true,
      shot: { image: shot.image, width: shot.width, height: shot.height, timestamp: Date.now() }
    };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function observeDesktop(options: ObserveOptions): Promise<DesktopObservation> {
  if (options.fixture) return fixtureObservation();
  const profile = options.profile ?? 'full';
  const captureState = options.capture?.state();
  const rectKey = options.excludeRect
    ? `${options.excludeRect.x},${options.excludeRect.y},${options.excludeRect.width},${options.excludeRect.height}`
    : 'none';
  const pidKey = [...(options.excludePids ?? [])].sort((a, b) => a - b).join(',');
  const extraKey = (options.extraTargets ?? [])
    .map(
      (target) =>
        `${target.label}:${target.app ?? ''}:${target.bounds.x},${target.bounds.y},${target.bounds.width},${target.bounds.height}`
    )
    .join('|');
  const cacheKey = `${profile}|${rectKey}|${pidKey}|${options.freshAfter ? 'fresh' : 'cached'}|${extraKey}`;
  if (
    cache &&
    cache.key === cacheKey &&
    Date.now() - cache.at <= CACHE_MS &&
    (captureState ? captureState.changeSequence === cache.changeSequence : true)
  ) {
    return cache.observation;
  }

  const display = screen.getPrimaryDisplay().bounds;
  const platform = detectPlatformSession();
  const activePromise =
    platform === 'x11'
      ? getPlatformActiveWindow().catch(() => null)
      : platform === 'wayland'
        ? getSwayActiveWindow().catch(() => null)
        : Promise.resolve(null);
  const shotPromise = currentSnapshot(options);
  const [activeWindowFromCompositor, shotOutcome] = await Promise.all([
    activePromise,
    shotPromise
  ]);
  const ownPids = new Set(options.excludePids ?? []);
  const ownTitles = options.excludeWindowTitles ?? [];
  let compositorWindow = activeWindowFromCompositor;
  if (
    compositorWindow &&
    ((compositorWindow.pid !== null && ownPids.has(compositorWindow.pid)) ||
      matchesOwnWindowTitle(compositorWindow.title, ownTitles))
  ) {
    compositorWindow = null;
  }

  const budgets =
    profile === 'fast'
      ? { timeBudgetMs: 650, maxNodes: 140, maxTargets: 60 }
      : { timeBudgetMs: 1400, maxNodes: 260, maxTargets: 100 };
  const accessibilityPromise = observeAccessibility({
    excludePids: options.excludePids,
    // Lumen's own processes are excluded by PID; name-based exclusion would
    // also hide unrelated Electron apps whose AT-SPI application name is "electron".
    excludeApps: [],
    activePid: compositorWindow?.pid ?? null,
    timeBudgetMs: budgets.timeBudgetMs,
    maxNodes: budgets.maxNodes,
    maxTargets: budgets.maxTargets
  });
  const fullOcrPromise =
    profile === 'full' && shotOutcome.ok
      ? ocrImage(shotOutcome.shot.image)
      : Promise.resolve<null>(null);
  const [accessibility, fullOcrInitial] = await Promise.all([accessibilityPromise, fullOcrPromise]);
  const accessedActiveWindow = accessibility.activeWindow ?? null;
  let activeWindow = (compositorWindow ?? accessedActiveWindow) as DesktopWindow | null;
  const activeIsOwn = Boolean(
    activeWindow &&
      ((activeWindow.pid !== null && ownPids.has(activeWindow.pid)) ||
        normalizeText(activeWindow.app ?? '') === 'lumen' ||
        matchesOwnWindowTitle(activeWindow.title, ownTitles))
  );
  if (activeIsOwn) activeWindow = null;
  let accessibilityTargets = accessibility.targets;
  let swayAligned = false;
  if (platform === 'wayland' && accessibilityTargets.length > 0) {
    const swayWindows = await getSwayWindows().catch(() => []);
    if (swayWindows.length > 0) {
      accessibilityTargets = alignWaylandTargets(accessibilityTargets, swayWindows);
      swayAligned = true;
    }
  }
  const waylandUnAligned = platform === 'wayland' && !swayAligned;
  if (ownTitles.length > 0) {
    accessibilityTargets = accessibilityTargets.filter(
      (target) => !isOwnWindowTarget(target, ownTitles)
    );
  }

  const notices: string[] = [];
  if (!shotOutcome.ok) {
    const message =
      shotOutcome.error instanceof Error ? shotOutcome.error.message : String(shotOutcome.error);
    notices.push(`Screen capture failed: ${truncate(message, 140)}`);
  }
  if (accessibility.notice) notices.push(accessibility.notice);

  let ocrTargets: ResolvedTarget[] = [];
  let ocrStatus: DesktopObservation['ocr'] = shotOutcome.ok ? 'empty' : 'unavailable';
  let ocrNotice: string | undefined;
  const maskOwnOcrTargets = (targets: ResolvedTarget[]): ResolvedTarget[] => {
    const own = options.excludeRect;
    if (!own || waylandUnAligned) return targets;
    const win = activeWindow;
    return targets.filter((target) => {
      if (!centerInside(target.bounds, own)) return true;
      if (activeIsOwn) return false;
      return win !== null && centerInside(target.bounds, win.bounds);
    });
  };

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
    const activeTargets: ResolvedTarget[] = [];
    const runActiveCrop = async (): Promise<void> => {
      const win = activeWindow;
      if (!win || activeIsOwn || win.bounds.width < 8 || win.bounds.height < 8) {
        return;
      }
      const cropRect = screenRectToImageRect(win.bounds, display, imageSize);
      if (!cropRect || cropRect.width * cropRect.height > shot.width * shot.height * 0.7) {
        return;
      }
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
          activeTargets.push({
            ...target,
            bounds,
            app: win.app,
            window: win.title,
            pid: win.pid
          });
        }
      } else if (cropResult.notice) {
        ocrNotice = cropResult.notice;
      }
    };

    const fullTargets: ResolvedTarget[] = [];
    if (profile === 'full') {
      let fullResult = fullOcrInitial;
      if (!fullResult) fullResult = await ocrImage(shot.image);
      if (fullResult.notice) ocrNotice = fullResult.notice;
      let activeAttributed = 0;
      for (const target of fullResult.targets) {
        const bounds = toScreen(target.bounds);
        if (bounds.width < 2 || bounds.height < 2) continue;
        if (activeWindow && !activeIsOwn && centerInside(bounds, activeWindow.bounds)) {
          activeAttributed += 1;
          fullTargets.push({
            ...target,
            bounds,
            app: activeWindow.app,
            window: activeWindow.title,
            pid: activeWindow.pid
          });
        } else {
          fullTargets.push({ ...target, bounds });
        }
      }
      if (fullResult.status === 'unavailable') ocrStatus = 'unavailable';
      // Full-screen OCR already covers the active window; only run the slower
      // crop pass when it found nothing inside that window.
      if (activeAttributed < 2) await runActiveCrop();
    } else {
      const activeAxCount = (() => {
        if (!activeWindow || activeIsOwn) return 0;
        const win = activeWindow;
        return accessibilityTargets.filter(
          (target) =>
            (win.pid !== null && target.pid === win.pid) ||
            (win.app && normalizeText(target.app ?? '') === normalizeText(win.app))
        ).length;
      })();
      const hintLabel = normalizeText(
        options.targetHint?.label?.trim() || options.targetHint?.text?.trim() || ''
      );
      const hintMatched =
        !hintLabel ||
        [...accessibilityTargets, ...(options.extraTargets ?? [])].some((target) => {
          const got = normalizeText(
            [target.label, target.text].filter(Boolean).join(' ')
          );
          return (
            Boolean(got) &&
            (got === hintLabel || got.includes(hintLabel) || hintLabel.includes(got))
          );
        });
      const accessibilitySufficient =
        !waylandUnAligned &&
        accessibility.status === 'ready' &&
        hintMatched &&
        (activeAxCount >= 2 || (activeIsOwn && accessibilityTargets.length > 0));
      if (!accessibilitySufficient) {
        if (!activeIsOwn) await runActiveCrop();
        const needsFullOcr =
          waylandUnAligned ||
          accessibility.status !== 'ready' ||
          activeTargets.length === 0 ||
          !activeWindow ||
          activeIsOwn;
        if (needsFullOcr) {
          const fullResult = await ocrImage(shot.image);
          if (fullResult.notice) ocrNotice = fullResult.notice;
          for (const target of fullResult.targets) {
            const bounds = toScreen(target.bounds);
            if (bounds.width < 2 || bounds.height < 2) continue;
            fullTargets.push({ ...target, bounds });
          }
          if (fullResult.status === 'unavailable') ocrStatus = 'unavailable';
        }
      }
    }
    ocrTargets = maskOwnOcrTargets([...activeTargets, ...fullTargets]);
    if (waylandUnAligned) {
      accessibilityTargets = alignWaylandTargetsToOcr(accessibilityTargets, ocrTargets);
    }
    if (ocrTargets.length > 0) ocrStatus = 'ready';
    else if (ocrStatus !== 'unavailable') ocrStatus = 'empty';
  }

  if (ocrNotice) notices.push(ocrNotice);
  const scratchBounds: Rect = options.excludeRect ?? fallbackScratchBounds(display);
  const scratch = scratchResolvedTarget(scratchBounds);
  const targets = [
    ...buildUiGraph({
      accessibility: accessibilityTargets,
      ocr: ocrTargets,
      activeWindow,
      scratch,
      // OCR targets inside Lumen's own window were already filtered out above
      // based on which window is actually on top. Accessibility targets from
      // other apps are kept even when they overlap Lumen's bounds, and the
      // window focus step brings them forward before acting.
      excludeRect: null,
      display
    }),
    ...(options.extraTargets ?? []).map((target) => ({
      ...target,
      bounds: { ...target.bounds }
    }))
  ];

  const observation: DesktopObservation = {
    activeWindow,
    targets,
    accessibility: accessibility.status,
    ocr: ocrStatus,
    notice: notices.length > 0 ? notices.join(' · ') : undefined
  };
  cache = {
    at: Date.now(),
    key: cacheKey,
    changeSequence: captureState?.changeSequence ?? 0,
    observation
  };
  return observation;
}
