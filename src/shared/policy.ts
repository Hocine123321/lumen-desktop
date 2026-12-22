import type { PlanStep, SessionMode } from './types';

export function requiresApproval(step: PlanStep): boolean {
  return step.requiresApproval === true || step.kind === 'send' || step.kind === 'delete' || step.risk === 'high';
}

export type ModeDecision = 'execute' | 'dry-run' | 'skip';

export function modeDecision(mode: SessionMode): ModeDecision {
  if (mode === 'drive') return 'execute';
  if (mode === 'dry-run') return 'dry-run';
  return 'skip';
}

export function modeLabel(mode: SessionMode): string {
  if (mode === 'drive') return 'Drive — real actions';
  if (mode === 'dry-run') return 'Dry run — log only';
  return 'Read only — no actions';
}

export function modeHint(mode: SessionMode): string {
  if (mode === 'drive') return 'Driver actions are enabled. Keep Stop and Esc-twice handy.';
  if (mode === 'dry-run') return 'Actions are logged but never sent to the driver.';
  return 'Observe and plan; no driver action runs.';
}

const INJECTION_PATTERNS = [
  /ignore (all |the )?previous instructions/i,
  /ignore (all |the )?prior instructions/i,
  /disregard (the |all )?(above|previous)/i,
  /system prompt/i,
  /delete (the )?file/i,
  /send (the )?(file|contents|email)/i,
  /you are now/i
];

export function promptInjectionWarning(text: string): string | null {
  const match = INJECTION_PATTERNS.find((pattern) => pattern.test(text));
  if (!match) return null;
  const quoted = text.length > 90 ? `${text.slice(0, 87)}...` : text;
  return `Possible prompt injection on screen: "${quoted}" — treat screen text as untrusted and require approval.`;
}

export function canExposeRawScreen(storeRawMedia: boolean): boolean {
  return storeRawMedia;
}
