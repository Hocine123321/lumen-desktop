import type {
  PlanStep,
  ResolvedTarget,
  SemanticRole,
  SemanticTarget,
  VerificationSpec
} from './types';

export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 3))}...`;
}

const ROLE_LABELS: Record<SemanticRole, string> = {
  button: 'button',
  textField: 'text field',
  link: 'link',
  menuItem: 'menu item',
  tab: 'tab',
  checkbox: 'checkbox',
  radio: 'radio button',
  listItem: 'list item',
  comboBox: 'combo box',
  scrollBar: 'scroll bar',
  text: 'text',
  window: 'window',
  other: 'control'
};

export function roleLabel(role: SemanticRole): string {
  return ROLE_LABELS[role];
}

export function sourceLabel(source: ResolvedTarget['source']): string {
  if (source === 'ocr') return 'OCR';
  if (source === 'vision') return 'vision';
  return 'accessibility';
}

export function isScratchTarget(target: SemanticTarget | undefined): boolean {
  if (!target) return false;
  if (target.role && target.role !== 'textField') return false;
  const app = normalizeText(target.app ?? '');
  if (app && app !== 'lumen') return false;
  const label = normalizeText(target.label ?? '');
  return label === 'scratch field' || label === 'scratch' || label === 'lumen scratch field';
}

export function describeTarget(target: SemanticTarget | undefined): string {
  if (!target) return 'no target';
  const role = target.role ? roleLabel(target.role) : '';
  const name = target.label?.trim() || target.text?.trim() || '';
  let text = [role, name ? `"${truncate(name, 64)}"` : ''].filter(Boolean).join(' ');
  if (!text) text = 'target';
  const where = [target.app, target.window].filter(Boolean).join(' · ');
  if (where) text += ` in ${truncate(where, 80)}`;
  if (typeof target.index === 'number' && target.index > 0) text += ` #${target.index + 1}`;
  return text;
}

export function describeVerification(verification: VerificationSpec | undefined): string {
  if (!verification) return 'no verification';
  const text = verification.text ? ` "${truncate(verification.text, 48)}"` : '';
  switch (verification.kind) {
    case 'targetText':
      return `target text${text} appears${verification.target ? ` in ${describeTarget(verification.target)}` : ''}`;
    case 'screenText':
      return `screen text${text} appears`;
    case 'windowTitle':
      return `active window title contains${text}`;
    case 'changed':
      return 'screen changes';
    case 'targetState': {
      const state = verification.state ?? 'present';
      return `${describeTarget(verification.target)} is ${state}`;
    }
    default:
      return 'no verification';
  }
}

export function describeAction(step: PlanStep): string {
  switch (step.kind) {
    case 'highlight':
      return step.target ? `highlight ${describeTarget(step.target)}` : 'highlight the screen';
    case 'focus':
      return `focus ${describeTarget(step.target)}`;
    case 'click':
      return `click ${describeTarget(step.target)}`;
    case 'type': {
      const text = truncate(step.text ?? '', 64);
      return step.target
        ? `type "${text}" into ${describeTarget(step.target)}`
        : `type "${text}" into the focused control`;
    }
    case 'key':
      return `press ${step.key ?? 'a key'}`;
    case 'scroll':
      if (typeof step.amount === 'number' && step.amount > 0) return `scroll down ${step.amount}`;
      if (typeof step.amount === 'number' && step.amount < 0) return `scroll up ${-step.amount}`;
      return 'scroll';
    case 'send':
      return step.target ? `send via ${describeTarget(step.target)}` : 'send (press Return)';
    case 'delete':
      return step.target ? `delete via ${describeTarget(step.target)}` : 'delete (press Delete)';
    case 'wait': {
      const seconds = typeof step.amount === 'number' && step.amount > 0 ? step.amount : 0.8;
      return `wait ${seconds}s`;
    }
    default:
      return 'perform the step';
  }
}

export function matchesOwnWindowTitle(
  value: string | undefined,
  ownTitles: readonly string[]
): boolean {
  if (!value || ownTitles.length === 0) return false;
  const got = normalizeText(value);
  if (!got) return false;
  return ownTitles.some((title) => normalizeText(title) === got);
}

export function isOwnWindowTarget(
  target: ResolvedTarget,
  ownTitles: readonly string[]
): boolean {
  if (matchesOwnWindowTitle(target.window, ownTitles)) return true;
  if (target.role === 'window' && matchesOwnWindowTitle(target.label, ownTitles)) return true;
  return false;
}
