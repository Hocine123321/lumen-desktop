import type { DesktopWindow, Rect, ResolvedTarget, SemanticTarget } from '../shared/types';
import { normalizeText } from '../shared/targets';
import { targetIsActiveWindowCandidate } from '../shared/uiGraph';

const MIN_TEXT_SCORE = 55;
const MIN_ROLE_SCORE = 25;
const AMBIGUOUS_MARGIN = 15;

export interface TargetResolutionContext {
  activeWindow?: DesktopWindow | null;
  display?: Rect | null;
  vision?: VisionGrounder;
}

export interface TargetResolutionReport {
  target: ResolvedTarget | null;
  candidates: ResolvedTarget[];
  confidence: number;
  ambiguous: boolean;
  reason: string;
}

export interface VisionGrounder {
  readonly name: string;
  locate(target: SemanticTarget, candidates: ResolvedTarget[]): Promise<ResolvedTarget[]>;
}

function fieldMatchScore(
  desired: string,
  candidates: Array<string | undefined>,
  exact: boolean
): number {
  const want = normalizeText(desired);
  if (!want) return 0;
  let best = 0;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const got = normalizeText(candidate);
    if (!got) continue;
    let score = 0;
    if (got === want) score = 100;
    else if (!exact) {
      if (` ${got} `.includes(` ${want} `) || ` ${want} `.includes(` ${got} `)) score = 70;
      else if (got.includes(want) || want.includes(got)) score = 52;
    }
    if (score > best) best = score;
  }
  return best;
}

export function scoreResolvedTarget(
  target: SemanticTarget,
  candidate: ResolvedTarget,
  context?: TargetResolutionContext
): number {
  const hasLabel = Boolean(target.label?.trim());
  const hasText = Boolean(target.text?.trim());
  const exact = target.exact === true;

  let queryScore = 0;
  if (hasLabel) {
    queryScore = Math.max(
      queryScore,
      fieldMatchScore(target.label ?? '', [candidate.label, candidate.text], exact)
    );
  }
  if (hasText) {
    queryScore = Math.max(
      queryScore,
      fieldMatchScore(target.text ?? '', [candidate.text, candidate.label], exact)
    );
  }
  if (hasLabel || hasText) {
    if (queryScore === 0) return 0;
  } else if (!target.role) {
    return 0;
  }

  let score = queryScore;
  if (target.role) {
    if (candidate.role === target.role) score += 25;
    else if (candidate.source === 'accessibility' && candidate.role !== 'other') score -= 20;
  }
  if (target.app?.trim() && candidate.app) {
    const want = normalizeText(target.app);
    const got = normalizeText(candidate.app);
    if (want && got) {
      if (got === want) score += 15;
      else if (got.includes(want) || want.includes(got)) score += 7;
      else score -= 80;
    }
  }
  if (target.window?.trim() && candidate.window) {
    const want = normalizeText(target.window);
    const got = normalizeText(candidate.window);
    if (want && got) {
      if (got === want) score += 10;
      else if (got.includes(want) || want.includes(got)) score += 5;
      else score -= 60;
    }
  }
  if (candidate.source === 'accessibility') score += 4;
  if (candidate.enabled === false) score -= 15;
  if ((target.role === 'textField' || target.role === 'comboBox') && candidate.focused) {
    score += 8;
  }
  if (
    (target.role === 'tab' || target.role === 'menuItem' || target.role === 'listItem') &&
    candidate.selected
  ) {
    score += 6;
  }
  if (context?.activeWindow) {
    const inActive = targetIsActiveWindowCandidate(candidate, context.activeWindow);
    const hasScope = Boolean(target.app?.trim() || target.window?.trim());
    if (inActive) score += hasScope ? 10 : 25;
    else if (!hasScope) score -= 15;
  }
  if (context?.display) {
    const display = context.display;
    const left = Math.max(candidate.bounds.x, display.x);
    const right = Math.min(candidate.bounds.x + candidate.bounds.width, display.x + display.width);
    const top = Math.max(candidate.bounds.y, display.y);
    const bottom = Math.min(
      candidate.bounds.y + candidate.bounds.height,
      display.y + display.height
    );
    if (right <= left || bottom <= top) score -= 20;
  }
  return score;
}

interface RankedTarget {
  candidate: ResolvedTarget;
  score: number;
  order: number;
}

function rankTargets(
  target: SemanticTarget,
  pool: ResolvedTarget[],
  context?: TargetResolutionContext
): RankedTarget[] {
  const hasTextQuery = Boolean(target.label?.trim() || target.text?.trim());
  const minimum = hasTextQuery
    ? MIN_TEXT_SCORE
    : target.role
      ? MIN_ROLE_SCORE
      : Number.POSITIVE_INFINITY;
  const ranked: RankedTarget[] = [];
  pool.forEach((candidate, order) => {
    const score = scoreResolvedTarget(target, candidate, context);
    if (score >= minimum) ranked.push({ candidate, score, order });
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked;
}

function reportFromPool(
  target: SemanticTarget,
  pool: ResolvedTarget[],
  context?: TargetResolutionContext,
  sourceNote = 'accessible'
): TargetResolutionReport {
  const ranked = rankTargets(target, pool, context);
  const index = typeof target.index === 'number' ? target.index : 0;
  const chosen = ranked[index];
  if (!chosen) {
    return {
      target: null,
      candidates: [],
      confidence: 0,
      ambiguous: false,
      reason: `No ${sourceNote} candidate matched ${target.label ?? target.text ?? target.role ?? 'target'}.`
    };
  }
  const confidence = Math.min(
    0.99,
    Math.max(0.2, chosen.candidate.confidence * Math.min(1, chosen.score / 130))
  );
  const rounded = Math.round(confidence * 100) / 100;
  const ambiguous =
    ranked.length > 1 &&
    (rounded < 0.7 || ranked[0].score - ranked[1].score < AMBIGUOUS_MARGIN);
  return {
    target: { ...chosen.candidate, confidence: rounded },
    candidates: ranked.slice(0, 5).map((entry) => ({ ...entry.candidate })),
    confidence: rounded,
    ambiguous,
    reason: ambiguous
      ? `Ambiguous match: "${chosen.candidate.label}" (${Math.round(chosen.score)}) is close to "${ranked[1]?.candidate.label ?? 'another candidate'}".`
      : `Matched ${sourceNote} target "${chosen.candidate.label}" with score ${Math.round(chosen.score)}.`
  };
}

export function resolveTargetDetailed(
  target: SemanticTarget | undefined,
  targets: ResolvedTarget[],
  context?: TargetResolutionContext
): TargetResolutionReport {
  if (!target) {
    return {
      target: null,
      candidates: [],
      confidence: 0,
      ambiguous: false,
      reason: 'No semantic target was provided.'
    };
  }
  const accessibility = targets.filter((candidate) => candidate.source === 'accessibility');
  const ocr = targets.filter((candidate) => candidate.source === 'ocr');
  const vision = targets.filter((candidate) => candidate.source === 'vision');
  const accessibilityReport = reportFromPool(target, accessibility, context, 'accessibility');
  if (accessibilityReport.target) return accessibilityReport;
  const ocrReport = reportFromPool(target, ocr, context, 'OCR');
  if (ocrReport.target) return ocrReport;
  if (vision.length > 0) {
    const visionReport = reportFromPool(target, vision, context, 'vision');
    if (visionReport.target) return visionReport;
  }
  return {
    target: null,
    candidates: [],
    confidence: 0,
    ambiguous: false,
    reason: `Could not resolve ${target.label ?? target.text ?? target.role ?? 'target'} via accessibility or OCR.`
  };
}

/**
 * Resolve a semantic target against observed targets.
 * Accessibility targets are always tried first; OCR targets are the fallback.
 */
export function resolveTargetFromTargets(
  target: SemanticTarget | undefined,
  targets: ResolvedTarget[],
  context?: TargetResolutionContext
): ResolvedTarget | null {
  return resolveTargetDetailed(target, targets, context).target;
}

export async function resolveTargetWithVision(
  target: SemanticTarget | undefined,
  targets: ResolvedTarget[],
  context?: TargetResolutionContext
): Promise<TargetResolutionReport> {
  const direct = resolveTargetDetailed(target, targets, context);
  if (direct.target || !target || !context?.vision) return direct;
  try {
    const grounded = await context.vision.locate(target, targets);
    if (grounded.length === 0) {
      return { ...direct, reason: `${direct.reason} Vision grounder found no candidates.` };
    }
    const visionReport = reportFromPool(target, grounded, context, `vision (${context.vision.name})`);
    if (visionReport.target) return visionReport;
    return { ...direct, reason: `${direct.reason} ${visionReport.reason}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...direct, reason: `${direct.reason} Vision grounding failed: ${message.slice(0, 120)}.` };
  }
}

export function rankTargetsForTest(
  target: SemanticTarget,
  targets: ResolvedTarget[],
  context?: TargetResolutionContext
): ResolvedTarget[] {
  const accessibility = targets.filter((candidate) => candidate.source === 'accessibility');
  const ocr = targets.filter((candidate) => candidate.source === 'ocr');
  const vision = targets.filter((candidate) => candidate.source === 'vision');
  return [
    ...rankTargets(target, accessibility, context),
    ...rankTargets(target, ocr, context),
    ...rankTargets(target, vision, context)
  ].map((entry) => entry.candidate);
}
