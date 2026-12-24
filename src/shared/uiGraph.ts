import type { DesktopWindow, Rect, ResolvedTarget } from './types';
import { normalizeText } from './targets';

export interface UiGraphInput {
  accessibility: ResolvedTarget[];
  ocr: ResolvedTarget[];
  vision?: ResolvedTarget[];
  activeWindow: DesktopWindow | null;
  scratch: ResolvedTarget;
  excludeRect?: Rect | null;
  display?: Rect | null;
  limit?: number;
}

function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function targetStableId(target: ResolvedTarget): string {
  const label = normalizeText(target.label).slice(0, 80);
  const text = normalizeText(target.text ?? '').slice(0, 80);
  const bucket = (value: number): number => Math.round(value / 16);
  const key = [
    target.source,
    normalizeText(target.app ?? ''),
    normalizeText(target.window ?? ''),
    target.role,
    label,
    text,
    bucket(target.bounds.x),
    bucket(target.bounds.y),
    bucket(target.bounds.width),
    bucket(target.bounds.height)
  ].join('|');
  return `${target.source === 'accessibility' ? 'ax' : target.source === 'vision' ? 'vision' : 'ocr'}-${hashText(key)}`;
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

function labelsMatch(a: string, b: string): boolean {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

function duplicatesExisting(target: ResolvedTarget, existing: ResolvedTarget[]): boolean {
  return existing.some(
    (candidate) =>
      overlapRatio(target.bounds, candidate.bounds) >= 0.35 &&
      labelsMatch(target.label, candidate.label)
  );
}

function centerInside(bounds: Rect, area: Rect): boolean {
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  return x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height;
}

export function targetIsActiveWindowCandidate(
  candidate: ResolvedTarget,
  activeWindow: DesktopWindow | null
): boolean {
  if (!activeWindow) return false;
  if (!centerInside(candidate.bounds, activeWindow.bounds)) return false;
  const candidateWindow = normalizeText(candidate.window ?? '');
  const activeTitle = normalizeText(activeWindow.title ?? '');
  if (
    candidateWindow &&
    activeTitle &&
    (candidateWindow === activeTitle ||
      candidateWindow.includes(activeTitle) ||
      activeTitle.includes(candidateWindow))
  ) {
    return true;
  }
  if (!candidate.app || !activeWindow.app) return true;
  const candidateApp = normalizeText(candidate.app);
  const activeApp = normalizeText(activeWindow.app);
  return (
    candidateApp === activeApp ||
    candidateApp.includes(activeApp) ||
    activeApp.includes(candidateApp)
  );
}

function displayVisible(target: ResolvedTarget, display: Rect | null): boolean {
  if (!display) return true;
  const left = Math.max(target.bounds.x, display.x);
  const right = Math.min(target.bounds.x + target.bounds.width, display.x + display.width);
  const top = Math.max(target.bounds.y, display.y);
  const bottom = Math.min(target.bounds.y + target.bounds.height, display.y + display.height);
  return right > left && bottom > top;
}

export function buildUiGraph(input: UiGraphInput): ResolvedTarget[] {
  const sortedAccessibility = [...input.accessibility]
    .filter((target) => displayVisible(target, input.display ?? null))
    .sort((a, b) => {
      const aActive = targetIsActiveWindowCandidate(a, input.activeWindow) ? 1 : 0;
      const bActive = targetIsActiveWindowCandidate(b, input.activeWindow) ? 1 : 0;
      return bActive - aActive || a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x;
    });
  const kept: ResolvedTarget[] = [input.scratch, ...sortedAccessibility];
  for (const source of [input.ocr, input.vision ?? []]) {
    for (const target of source) {
      // Only mask OCR text inside Lumen's own window when Lumen is actually on
      // top (the caller passes excludeRect only then). Accessibility targets
      // are already filtered by Lumen's PID and must survive overlap so the
      // planner can target windows behind Lumen's bounds.
      if (input.excludeRect && centerInside(target.bounds, input.excludeRect)) continue;
      if (!displayVisible(target, input.display ?? null)) continue;
      if (duplicatesExisting(target, kept)) continue;
      kept.push(target);
    }
  }
  const interactiveRoles = new Set([
    'button',
    'link',
    'menuItem',
    'textField',
    'checkbox',
    'radio',
    'tab',
    'comboBox',
    'listItem',
    'scrollBar'
  ]);
  const ranked = kept
    .map((target, order) => {
      const isScratch = target === input.scratch;
      const active = targetIsActiveWindowCandidate(target, input.activeWindow);
      let rank = 0;
      if (isScratch) rank += 1000;
      if (active) rank += 100;
      if (target.source === 'accessibility') rank += 20;
      if (target.role === 'window') rank += 30;
      if (interactiveRoles.has(target.role)) rank += 12;
      if (target.enabled === false) rank -= 15;
      if (target.focused) rank += 8;
      return { target, order, rank };
    })
    .sort((a, b) => b.rank - a.rank || a.order - b.order)
    .slice(0, Math.max(1, input.limit ?? 120))
    .map(({ target }) => ({ ...target, id: targetStableId(target) }));
  return ranked;
}

export function isPointInside(bounds: Rect, x: number, y: number): boolean {
  return x >= bounds.x && x <= bounds.x + bounds.width && y >= bounds.y && y <= bounds.y + bounds.height;
}
