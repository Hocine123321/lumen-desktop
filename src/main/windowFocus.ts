import { getActiveWindow } from './desktop';
import { runXdotool } from './driver/xdotool';
import { detectPlatformSession } from './platform';
import { getSwayWindows, runSwayCommand } from './sway';
import type { DesktopWindow, Rect } from '../shared/types';
import {
  chooseBestWindow,
  windowMatchesFocusTarget,
  type WindowCandidate,
  type WindowFocusTarget
} from '../shared/windowing';

export interface FocusWindowOptions {
  ownPids: number[];
}

export interface FocusWindowResult {
  ok: boolean;
  detail: string;
}

const MAX_X11_CANDIDATES = 16;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    typeof values.HEIGHT !== 'number' ||
    values.WIDTH <= 0 ||
    values.HEIGHT <= 0
  ) {
    return null;
  }
  return { x: values.X, y: values.Y, width: values.WIDTH, height: values.HEIGHT };
}

function candidateFromDesktopWindow(window: DesktopWindow): WindowCandidate {
  return {
    id: window.id,
    title: window.title,
    app: window.app,
    pid: window.pid,
    bounds: window.bounds
  };
}

function describeTarget(target: WindowFocusTarget): string {
  return (
    target.window ||
    target.title ||
    target.app ||
    (target.pid ? `pid ${target.pid}` : 'window')
  );
}

async function x11WindowCandidate(id: string): Promise<WindowCandidate | null> {
  const [title, pidText, className, geometry] = await Promise.all([
    runXdotool(['getwindowname', id], 1800).catch(() => ''),
    runXdotool(['getwindowpid', id], 1800).catch(() => ''),
    runXdotool(['getwindowclassname', id], 1800).catch(() => ''),
    runXdotool(['getwindowgeometry', '--shell', id], 1800).catch(() => '')
  ]);
  const parsedPid = Number.parseInt(pidText.trim(), 10);
  return {
    id,
    title: title.trim() || 'Untitled window',
    className: className.trim() || undefined,
    pid: Number.isFinite(parsedPid) ? parsedPid : null,
    bounds: parseGeometry(geometry) ?? undefined
  };
}

async function collectX11Candidates(
  target: WindowFocusTarget,
  ownPids: ReadonlySet<number>
): Promise<WindowCandidate[]> {
  const searches: string[][] = [];
  const ids: string[] = [];
  const seen = new Set<string>();
  if (typeof target.pid === 'number' && target.pid !== null) {
    searches.push(['search', '--onlyvisible', '--pid', String(target.pid)]);
  }
  const wantedTitle = target.window || target.title;
  if (wantedTitle) {
    const withoutEllipsis = wantedTitle.replace(/\.\.\.$/, '');
    searches.push(['search', '--onlyvisible', '--name', escapeRegex(withoutEllipsis)]);
  }
  if (target.app) {
    const app = escapeRegex(target.app);
    searches.push(['search', '--onlyvisible', '--class', app]);
    searches.push(['search', '--onlyvisible', '--classname', app]);
  }
  if (searches.length === 0) {
    searches.push(['search', '--onlyvisible', '--name', '.']);
  }
  const addSearchResults = async (args: string[]): Promise<void> => {
    try {
      const output = await runXdotool(args, 2200);
      for (const token of output.split(/\s+/)) {
        const id = token.trim();
        if (!/^\d+$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        if (ids.length >= MAX_X11_CANDIDATES) break;
      }
    } catch {
      // Try the next search strategy.
    }
  };
  for (const args of searches) {
    await addSearchResults(args);
    if (ids.length >= MAX_X11_CANDIDATES) break;
  }
  const fallbackSearch = async (): Promise<void> => {
    await addSearchResults(['search', '--onlyvisible', '--name', '.']);
  };
  let usedFallback = false;
  if (ids.length === 0 && target.bounds) {
    usedFallback = true;
    await fallbackSearch();
  }
  const fetchCandidates = async (): Promise<WindowCandidate[]> => {
    const details = await Promise.all(ids.map((id) => x11WindowCandidate(id)));
    return details.filter(
      (candidate): candidate is WindowCandidate =>
        candidate !== null &&
        !(
          typeof candidate.pid === 'number' &&
          candidate.pid !== null &&
          ownPids.has(candidate.pid)
        )
    );
  };
  let candidates = await fetchCandidates();
  if (candidates.length === 0 && target.bounds && !usedFallback) {
    const before = ids.length;
    await fallbackSearch();
    if (ids.length > before) candidates = await fetchCandidates();
  }
  return candidates;
}

async function activeX11Matches(
  target: WindowFocusTarget,
  ownPids: ReadonlySet<number>
): Promise<DesktopWindow | null> {
  const active = await getActiveWindow().catch(() => null);
  if (!active) return null;
  return windowMatchesFocusTarget(candidateFromDesktopWindow(active), target, ownPids)
    ? active
    : null;
}

async function focusX11Window(
  target: WindowFocusTarget,
  ownPids: ReadonlySet<number>
): Promise<FocusWindowResult> {
  const activeTarget = await activeX11Matches(target, ownPids);
  if (activeTarget) {
    // The target may already have keyboard focus while Lumen is stacked above
    // it (for example after a temporary hide/show during observation). Raise it
    // so the pointer action lands on the target instead of on Lumen.
    try {
      await runXdotool(['windowraise', activeTarget.id], 1400);
    } catch {
      // Raising is best effort when it is already the active window.
    }
    await delay(80);
    return { ok: true, detail: 'already focused' };
  }
  const candidates = await collectX11Candidates(target, ownPids);
  const best = chooseBestWindow(candidates, target, ownPids);
  if (!best) {
    return {
      ok: false,
      detail: `No open window matched ${describeTarget(target)}.`
    };
  }
  let activated = false;
  try {
    await runXdotool(['windowactivate', '--sync', best.id], 2400);
    activated = true;
  } catch {
    activated = false;
  }
  if (!activated) {
    try {
      await runXdotool(['windowraise', best.id], 1800);
      await runXdotool(['windowfocus', best.id], 1800);
      activated = true;
    } catch {
      activated = false;
    }
  }
  await delay(140);
  let active = await getActiveWindow().catch(() => null);
  const matches = (window: DesktopWindow | null): boolean =>
    Boolean(
      window &&
        (window.id === best.id ||
          windowMatchesFocusTarget(candidateFromDesktopWindow(window), target, ownPids))
    );
  if (!matches(active)) {
    try {
      await runXdotool(['windowraise', best.id], 1800);
      await runXdotool(['windowfocus', best.id], 1800);
    } catch {
      // Activation was already attempted; report what actually happened below.
    }
    await delay(140);
    active = await getActiveWindow().catch(() => null);
  }
  if (active && !matches(active) && !activated) {
    return {
      ok: false,
      detail: `Could not focus "${best.title}" (active window is "${active.title}").`
    };
  }
  if (!activated && !active) {
    return { ok: false, detail: `Could not focus "${best.title}".` };
  }
  if (active && !matches(active)) {
    return {
      ok: true,
      detail: `activated "${best.title}" (active window reports "${active.title}")`
    };
  }
  return { ok: true, detail: `focused "${best.title}"` };
}

function swayCandidate(window: {
  id: string | number;
  title: string;
  appId: string;
  pid: number | null;
  bounds: Rect;
  focused: boolean;
}): WindowCandidate {
  return {
    id: String(window.id),
    title: window.title,
    app: window.appId,
    appId: window.appId,
    pid: window.pid,
    bounds: window.bounds,
    focused: window.focused
  };
}

async function focusWaylandWindow(
  target: WindowFocusTarget,
  ownPids: ReadonlySet<number>
): Promise<FocusWindowResult> {
  const windows = await getSwayWindows(true).catch(() => []);
  if (windows.length === 0) {
    return { ok: false, detail: 'No compositor window list is available to focus a window.' };
  }
  const candidates = windows.map((window) => swayCandidate(window));
  const focused = candidates.find((candidate) => candidate.focused) ?? null;
  if (focused && windowMatchesFocusTarget(focused, target, ownPids)) {
    return { ok: true, detail: 'already focused' };
  }
  const best = chooseBestWindow(candidates, target, ownPids);
  if (!best) {
    return { ok: false, detail: `No open window matched ${describeTarget(target)}.` };
  }
  const accepted = await runSwayCommand(`[con_id=${best.id}] focus`);
  if (!accepted) {
    return { ok: false, detail: `Could not focus "${best.title}" through sway.` };
  }
  await delay(140);
  const refreshed = await getSwayWindows(true).catch(() => []);
  const nowFocused = refreshed.find((window) => window.focused);
  if (nowFocused && String(nowFocused.id) !== best.id) {
    return {
      ok: false,
      detail: `Sway focused "${nowFocused.title}" instead of "${best.title}".`
    };
  }
  return { ok: true, detail: `focused "${best.title}"` };
}

export async function focusWindowForTarget(
  target: WindowFocusTarget,
  options: FocusWindowOptions
): Promise<FocusWindowResult> {
  const hasIdentity = Boolean(
    target.app ||
      target.window ||
      target.title ||
      (typeof target.pid === 'number' && target.pid !== null) ||
      target.bounds
  );
  if (!hasIdentity) {
    return { ok: false, detail: 'No window identity was provided.' };
  }
  const ownPids = new Set(options.ownPids);
  const platform = detectPlatformSession();
  if (platform === 'wayland') return focusWaylandWindow(target, ownPids);
  if (platform === 'x11') return focusX11Window(target, ownPids);
  return { ok: false, detail: 'Window focus is unavailable on this platform.' };
}
