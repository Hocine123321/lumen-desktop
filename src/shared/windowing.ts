import type { Rect } from './types';
import { normalizeText } from './targets';

export interface WindowFocusTarget {
  app?: string;
  window?: string;
  title?: string;
  pid?: number | null;
  bounds?: Rect;
}

export interface WindowCandidate {
  id: string;
  title: string;
  app?: string;
  appId?: string;
  className?: string;
  pid?: number | null;
  bounds?: Rect;
  focused?: boolean;
}

function normalizedVariants(values: Array<string | undefined>): string[] {
  const variants = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    const normalized = normalizeText(value);
    if (normalized) variants.add(normalized);
  }
  return [...variants];
}

function textMatchScore(wanted: string[], candidate: string): { score: number; matched: boolean } {
  if (!candidate) return { score: 0, matched: false };
  let best = 0;
  for (const want of wanted) {
    if (candidate === want) best = Math.max(best, 100);
    else if (candidate.includes(want) || want.includes(candidate)) best = Math.max(best, 55);
  }
  return { score: best, matched: best > 0 };
}

function centerInside(bounds: Rect, area: Rect): boolean {
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  const margin = 8;
  return (
    x >= area.x - margin &&
    x <= area.x + area.width + margin &&
    y >= area.y - margin &&
    y <= area.y + area.height + margin
  );
}

function isOwnCandidate(candidate: WindowCandidate, ownPids?: ReadonlySet<number>): boolean {
  return Boolean(
    ownPids &&
      typeof candidate.pid === 'number' &&
      ownPids.has(candidate.pid)
  );
}

function candidateTitleWanted(target: WindowFocusTarget): string[] {
  return normalizedVariants([target.window, target.title]);
}

function candidateAppWanted(target: WindowFocusTarget): string[] {
  return normalizedVariants([target.app]);
}

export function scoreWindowCandidate(
  candidate: WindowCandidate,
  target: WindowFocusTarget,
  ownPids?: ReadonlySet<number>
): number {
  if (isOwnCandidate(candidate, ownPids)) return Number.NEGATIVE_INFINITY;
  let score = 0;
  let identified = false;

  if (
    typeof target.pid === 'number' &&
    target.pid !== null &&
    typeof candidate.pid === 'number' &&
    candidate.pid === target.pid
  ) {
    score += 120;
    identified = true;
  }

  const titleWanted = candidateTitleWanted(target);
  if (titleWanted.length > 0) {
    const candidateTitle = normalizeText(candidate.title);
    const titleMatch = textMatchScore(titleWanted, candidateTitle);
    if (titleMatch.matched) {
      score += titleMatch.score * 0.8;
      identified = true;
    }
  }

  const appWanted = candidateAppWanted(target);
  if (appWanted.length > 0) {
    const appValues = normalizedVariants([candidate.app, candidate.appId, candidate.className]);
    let bestApp = 0;
    for (const appValue of appValues) {
      const appMatch = textMatchScore(appWanted, appValue);
      if (appMatch.matched) bestApp = Math.max(bestApp, appMatch.score);
    }
    if (bestApp > 0) {
      score += bestApp * 0.55;
      identified = true;
    }
  }

  if (target.bounds && candidate.bounds && centerInside(target.bounds, candidate.bounds)) {
    score += 35;
    identified = true;
  }

  if (!identified) return Number.NEGATIVE_INFINITY;
  if (candidate.focused) score += 4;
  return score;
}

export function windowMatchesFocusTarget(
  candidate: WindowCandidate,
  target: WindowFocusTarget,
  ownPids?: ReadonlySet<number>
): boolean {
  if (isOwnCandidate(candidate, ownPids)) return false;
  if (
    typeof target.pid === 'number' &&
    target.pid !== null &&
    typeof candidate.pid === 'number' &&
    candidate.pid === target.pid
  ) {
    const titleWanted = candidateTitleWanted(target);
    if (titleWanted.length === 0) return true;
    if (textMatchScore(titleWanted, normalizeText(candidate.title)).matched) return true;
  }
  const titleWanted = candidateTitleWanted(target);
  if (titleWanted.length > 0) {
    return textMatchScore(titleWanted, normalizeText(candidate.title)).matched;
  }
  const appWanted = candidateAppWanted(target);
  if (appWanted.length === 0) return false;
  const appValues = normalizedVariants([candidate.app, candidate.appId, candidate.className]);
  return appValues.some((value) => textMatchScore(appWanted, value).matched);
}

export function chooseBestWindow(
  candidates: WindowCandidate[],
  target: WindowFocusTarget,
  ownPids?: ReadonlySet<number>
): WindowCandidate | null {
  let best: WindowCandidate | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const score = scoreWindowCandidate(candidate, target, ownPids);
    if (!Number.isFinite(score)) continue;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}
