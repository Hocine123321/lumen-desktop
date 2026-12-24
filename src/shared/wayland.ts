import type { Rect, ResolvedTarget } from './types';
import { normalizeText } from './targets';

export interface WaylandWindowInfo {
  id: string;
  appId: string;
  pid: number | null;
  title: string;
  bounds: Rect;
  focused: boolean;
}

interface SwayNodeLike {
  id?: number;
  type?: string;
  name?: string | null;
  app_id?: string | null;
  pid?: number;
  rect?: Partial<Rect>;
  focused?: boolean;
  visible?: boolean;
  window_properties?: { class?: string; instance?: string; title?: string } | null;
  nodes?: SwayNodeLike[];
  floating_nodes?: SwayNodeLike[];
}

function validRect(rect: SwayNodeLike['rect']): Rect | null {
  if (!rect || typeof rect !== 'object') return null;
  const { x, y, width, height } = rect;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  ) {
    return null;
  }
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/**
 * Extract visible window views from a sway/i3 `get_tree` reply. Sway reports
 * the real screen geometry of every window, which Wayland clients themselves
 * cannot know.
 */
export function parseSwayWindows(tree: unknown): WaylandWindowInfo[] {
  const windows: WaylandWindowInfo[] = [];
  const visit = (node: SwayNodeLike | null | undefined): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.nodes)) {
      for (const child of node.nodes) visit(child);
    }
    if (Array.isArray(node.floating_nodes)) {
      for (const child of node.floating_nodes) visit(child);
    }
    if (node.type !== 'con') return;
    const isView = node.app_id !== undefined || node.window_properties !== undefined;
    if (!isView || node.visible === false) return;
    const bounds = validRect(node.rect);
    if (!bounds) return;
    const appId =
      typeof node.app_id === 'string' && node.app_id
        ? node.app_id
        : (node.window_properties?.class ?? '');
    const title =
      typeof node.name === 'string' && node.name
        ? node.name
        : (node.window_properties?.title ?? '');
    windows.push({
      id: typeof node.id === 'number' ? String(node.id) : `${appId}:${title}`,
      appId,
      pid: typeof node.pid === 'number' && node.pid > 0 ? node.pid : null,
      title,
      bounds,
      focused: node.focused === true
    });
  };
  visit(tree as SwayNodeLike);
  return windows;
}

function sameApp(window: WaylandWindowInfo, target: ResolvedTarget): boolean {
  const want = normalizeText(target.app ?? '');
  const got = normalizeText(window.appId);
  if (!want || !got) return false;
  return got === want || got.includes(want) || want.includes(got);
}

function matchSwayWindow(
  target: ResolvedTarget,
  windows: WaylandWindowInfo[]
): WaylandWindowInfo | null {
  const title = normalizeText(target.label);
  if (!title) return null;
  const byTitle = windows.filter((window) => normalizeText(window.title) === title);
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) {
    const byApp = byTitle.filter((window) => sameApp(window, target));
    if (byApp.length === 1) return byApp[0];
  }
  return null;
}

function groupKey(target: ResolvedTarget): string {
  return `${normalizeText(target.app ?? '')}\u0000${normalizeText(target.window ?? target.label)}`;
}

/**
 * On Wayland, GTK reports accessibility extents relative to the window because
 * Wayland has no global window position. When compositor geometry is available
 * (sway), shift every accessibility target of a matched window by the offset
 * between the window's real screen origin and the extents it reported.
 */
export function alignWaylandTargets(
  targets: ResolvedTarget[],
  windows: WaylandWindowInfo[]
): ResolvedTarget[] {
  if (targets.length === 0 || windows.length === 0) return targets;
  const offsets = new Map<string, { dx: number; dy: number }>();
  for (const target of targets) {
    if (target.source !== 'accessibility' || target.role !== 'window') continue;
    const key = groupKey(target);
    if (offsets.has(key)) continue;
    const match = matchSwayWindow(target, windows);
    if (!match) continue;
    const dx = match.bounds.x - target.bounds.x;
    const dy = match.bounds.y - target.bounds.y;
    if (dx !== 0 || dy !== 0) offsets.set(key, { dx, dy });
  }
  if (offsets.size === 0) return targets;
  return targets.map((target) => {
    if (target.source !== 'accessibility') return target;
    const offset = offsets.get(groupKey(target));
    if (!offset) return target;
    return {
      ...target,
      bounds: {
        x: Math.round(target.bounds.x + offset.dx),
        y: Math.round(target.bounds.y + offset.dy),
        width: target.bounds.width,
        height: target.bounds.height
      }
    };
  });
}

const INTERACTIVE_ROLES = new Set<ResolvedTarget['role']>([
  'button',
  'link',
  'menuItem',
  'textField',
  'tab',
  'checkbox',
  'radio',
  'comboBox',
  'listItem'
]);

/**
 * On Wayland compositors without a compositor geometry API (anything but
 * sway), accessibility extents are window-relative. When the screen OCR sees
 * exactly one uniquely labelled control, its bounds are absolute screen
 * coordinates and can replace the relative accessibility rectangle.
 */
export function alignWaylandTargetsToOcr(
  targets: ResolvedTarget[],
  ocr: ResolvedTarget[]
): ResolvedTarget[] {
  if (targets.length === 0 || ocr.length === 0) return targets;
  const ocrByLabel = new Map<string, ResolvedTarget[]>();
  for (const target of ocr) {
    if (target.source !== 'ocr') continue;
    const label = normalizeText(target.label);
    if (!label) continue;
    const list = ocrByLabel.get(label);
    if (list) list.push(target);
    else ocrByLabel.set(label, [target]);
  }
  if (ocrByLabel.size === 0) return targets;
  return targets.map((target) => {
    if (target.source !== 'accessibility' || !INTERACTIVE_ROLES.has(target.role)) {
      return target;
    }
    const label = normalizeText(target.label);
    if (!label) return target;
    const candidates = ocrByLabel.get(label);
    if (!candidates || candidates.length !== 1) return target;
    const match = candidates[0];
    const changed =
      Math.abs(match.bounds.x - target.bounds.x) > 1 ||
      Math.abs(match.bounds.y - target.bounds.y) > 1 ||
      Math.abs(match.bounds.width - target.bounds.width) > 2 ||
      Math.abs(match.bounds.height - target.bounds.height) > 2;
    if (!changed) return target;
    return { ...target, bounds: { ...match.bounds } };
  });
}
