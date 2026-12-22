import type { ResolvedTarget, SemanticTarget } from '../shared/types';
import { normalizeText } from '../shared/targets';

const MIN_TEXT_SCORE = 55;
const MIN_ROLE_SCORE = 25;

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

export function scoreResolvedTarget(target: SemanticTarget, candidate: ResolvedTarget): number {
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
  return score;
}

interface RankedTarget {
  candidate: ResolvedTarget;
  score: number;
  order: number;
}

function rankTargets(target: SemanticTarget, pool: ResolvedTarget[]): RankedTarget[] {
  const hasTextQuery = Boolean(target.label?.trim() || target.text?.trim());
  const minimum = hasTextQuery ? MIN_TEXT_SCORE : target.role ? MIN_ROLE_SCORE : Number.POSITIVE_INFINITY;
  const ranked: RankedTarget[] = [];
  pool.forEach((candidate, order) => {
    const score = scoreResolvedTarget(target, candidate);
    if (score >= minimum) ranked.push({ candidate, score, order });
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked;
}

function pickFromPool(target: SemanticTarget, pool: ResolvedTarget[]): ResolvedTarget | null {
  const ranked = rankTargets(target, pool);
  const index = typeof target.index === 'number' ? target.index : 0;
  const chosen = ranked[index];
  if (!chosen) return null;
  const confidence = Math.min(
    0.99,
    Math.max(0.2, chosen.candidate.confidence * Math.min(1, chosen.score / 130))
  );
  return {
    ...chosen.candidate,
    confidence: Math.round(confidence * 100) / 100
  };
}

/**
 * Resolve a semantic target against observed targets.
 * Accessibility targets are always tried first; OCR targets are the fallback.
 */
export function resolveTargetFromTargets(
  target: SemanticTarget | undefined,
  targets: ResolvedTarget[]
): ResolvedTarget | null {
  if (!target) return null;
  const accessibility = targets.filter((candidate) => candidate.source === 'accessibility');
  const ocr = targets.filter((candidate) => candidate.source === 'ocr');
  return pickFromPool(target, accessibility) ?? pickFromPool(target, ocr);
}

export function rankTargetsForTest(target: SemanticTarget, targets: ResolvedTarget[]): ResolvedTarget[] {
  const accessibility = targets.filter((candidate) => candidate.source === 'accessibility');
  const ocr = targets.filter((candidate) => candidate.source === 'ocr');
  return [...rankTargets(target, accessibility), ...rankTargets(target, ocr)].map(
    (entry) => entry.candidate
  );
}
