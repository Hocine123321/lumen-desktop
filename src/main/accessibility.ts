import { Message, sessionBus, type MessageBus } from 'dbus-next';
import type { DesktopWindow, Rect, ResolvedTarget } from '../shared/types';
import { decodeAtspiStates, mapAtspiRole } from '../shared/atspi';
import { normalizeText, truncate } from '../shared/targets';

const ACCESSIBLE = 'org.a11y.atspi.Accessible';
const COMPONENT = 'org.a11y.atspi.Component';
const APPLICATION = 'org.a11y.atspi.Application';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const A11Y_BUS_SERVICE = 'org.a11y.Bus';
const A11Y_BUS_PATH = '/org/a11y/bus';
const REGISTRY_SERVICE = 'org.a11y.atspi.Registry';
const REGISTRY_PATH = '/org/a11y/atspi/accessible/root';

const STATE_ACTIVE = 1;
const STATE_CHECKED = 4;
const STATE_DEFUNCT = 6;
const STATE_EDITABLE = 7;
const STATE_ENABLED = 8;
const STATE_FOCUSED = 12;
const STATE_SELECTED = 23;
const STATE_SHOWING = 25;
const STATE_STALE = 27;
const STATE_VISIBLE = 30;
const BUS_COOLDOWN_MS = 15_000;
const ACTIVE_CACHE_MS = 1200;

export interface AccessibilityOptions {
  excludePids?: number[];
  excludeApps?: string[];
  activePid?: number | null;
  maxNodes?: number;
  maxTargets?: number;
  timeBudgetMs?: number;
}

export interface AccessibilityResult {
  status: 'ready' | 'unavailable' | 'empty';
  targets: ResolvedTarget[];
  activeWindow?: DesktopWindow | null;
  notice?: string;
}

let helperBus: MessageBus | null = null;
let a11yBus: MessageBus | null = null;
let a11yAddress: string | null = null;
let cooldownUntil = 0;
let cooldownNotice = '';
let activeWindowCache: { at: number; window: DesktopWindow | null } | null = null;

const LEAF_ROLES = new Set([
  'push button',
  'button',
  'toggle button',
  'check box',
  'radio button',
  'label',
  'static',
  'link',
  'entry',
  'password text',
  'scroll bar',
  'page tab',
  'menu item',
  'check menu item',
  'radio menu item',
  'text',
  'paragraph',
  'heading',
  'caption'
]);

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

async function dbusCall(
  bus: MessageBus,
  destination: string,
  path: string,
  iface: string,
  member: string,
  signature = '',
  body: unknown[] = [],
  timeoutMs = 800
): Promise<unknown[]> {
  const message = new Message({ destination, path, interface: iface, member, signature, body });
  const reply = await withTimeout(bus.call(message), timeoutMs, `${member}`);
  return reply?.body ?? [];
}

function getHelperBus(): MessageBus {
  if (!helperBus) {
    const bus = sessionBus();
    bus.on('error', () => {
      if (helperBus === bus) helperBus = null;
    });
    helperBus = bus;
  }
  return helperBus;
}

function dropA11yBus(): void {
  if (a11yBus) {
    try {
      a11yBus.disconnect();
    } catch {
      // The connection is already gone.
    }
  }
  a11yBus = null;
  a11yAddress = null;
}

function getA11yBus(address: string): MessageBus {
  if (a11yBus) return a11yBus;
  const bus = sessionBus({ busAddress: address });
  bus.on('error', () => {
    if (a11yBus === bus) {
      a11yBus = null;
      a11yAddress = null;
    }
  });
  a11yBus = bus;
  return bus;
}

async function resolveA11yAddress(): Promise<string> {
  if (a11yAddress) return a11yAddress;
  const helper = getHelperBus();
  const body = await dbusCall(
    helper,
    A11Y_BUS_SERVICE,
    A11Y_BUS_PATH,
    A11Y_BUS_SERVICE,
    'GetAddress',
    '',
    [],
    1500
  );
  const address = typeof body[0] === 'string' ? body[0].trim() : '';
  if (!address) throw new Error('org.a11y.Bus returned no accessibility bus address.');
  a11yAddress = address;
  return address;
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function parseChildren(value: unknown): Array<[string, string]> {
  if (!Array.isArray(value)) return [];
  const children: Array<[string, string]> = [];
  for (const entry of value) {
    if (
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      typeof entry[1] === 'string' &&
      entry[0] &&
      entry[1]
    ) {
      children.push([entry[0], entry[1]]);
    }
  }
  return children;
}

function parseExtents(body: unknown): Rect | null {
  const candidate = Array.isArray(body) && Array.isArray(body[0]) ? body[0] : body;
  if (!Array.isArray(candidate)) return null;
  const [x, y, width, height] = candidate;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  ) {
    return null;
  }
  if (![x, y, width, height].every(Number.isFinite) || width < 2 || height < 2) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

async function readStringProperty(
  bus: MessageBus,
  destination: string,
  path: string,
  iface: string,
  property: string
): Promise<string> {
  try {
    const body = await dbusCall(
      bus,
      destination,
      path,
      PROPERTIES,
      'Get',
      'ss',
      [iface, property],
      700
    );
    const value = body[0];
    if (value && typeof value === 'object' && 'value' in value) {
      return cleanText((value as { value: unknown }).value);
    }
    return cleanText(value);
  } catch {
    return '';
  }
}

async function readApplicationPid(
  bus: MessageBus,
  destination: string,
  path: string
): Promise<number | null> {
  try {
    const body = await dbusCall(
      bus,
      destination,
      path,
      PROPERTIES,
      'Get',
      'ss',
      [APPLICATION, 'Id'],
      700
    );
    const variant = body[0];
    const raw =
      variant && typeof variant === 'object' && 'value' in variant
        ? (variant as { value: unknown }).value
        : variant;
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

async function readRoleName(bus: MessageBus, destination: string, path: string): Promise<string> {
  try {
    const body = await dbusCall(bus, destination, path, ACCESSIBLE, 'GetRoleName', '', [], 700);
    return typeof body[0] === 'string' ? body[0].trim() : '';
  } catch {
    return '';
  }
}

async function readStates(bus: MessageBus, destination: string, path: string): Promise<number[]> {
  try {
    const body = await dbusCall(bus, destination, path, ACCESSIBLE, 'GetState', '', [], 700);
    const words = Array.isArray(body[0])
      ? body[0].filter((word): word is number => typeof word === 'number')
      : [];
    return decodeAtspiStates(words);
  } catch {
    return [];
  }
}

async function readExtents(bus: MessageBus, destination: string, path: string): Promise<Rect | null> {
  try {
    const body = await dbusCall(bus, destination, path, COMPONENT, 'GetExtents', 'u', [0], 700);
    return parseExtents(body);
  } catch {
    return null;
  }
}

async function readChildren(
  bus: MessageBus,
  destination: string,
  path: string
): Promise<Array<[string, string]>> {
  try {
    const body = await dbusCall(bus, destination, path, ACCESSIBLE, 'GetChildren', '', [], 700);
    return parseChildren(body[0]);
  } catch {
    return [];
  }
}

function describeBusError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (
    lower.includes('serviceunknown') ||
    lower.includes('name has no owner') ||
    lower.includes('not provided by any .service') ||
    lower.includes('no such name')
  ) {
    return 'Accessibility bus (AT-SPI) is not running; using OCR fallback only.';
  }
  if (
    lower.includes('enoent') ||
    lower.includes('dbus_session_bus_address') ||
    lower.includes('not enough parameters') ||
    (lower.includes('address') && lower.includes('bus'))
  ) {
    return 'No D-Bus session bus is available for accessibility; using OCR fallback only.';
  }
  return `Accessibility scan unavailable: ${truncate(message, 140)}. OCR fallback only.`;
}

interface AppInfo {
  dest: string;
  path: string;
  appName: string;
  pid: number | null;
}

interface QueueItem {
  dest: string;
  path: string;
  depth: number;
  windowName?: string;
}

async function discoverActiveWindow(
  bus: MessageBus,
  appInfos: AppInfo[],
  rootCache: Map<string, Array<[string, string]>>
): Promise<{ activeWindow: DesktopWindow | null; activeDest: string | null }> {
  if (activeWindowCache && Date.now() - activeWindowCache.at <= ACTIVE_CACHE_MS) {
    const cachedWindow = activeWindowCache.window;
    const activeDest = cachedWindow?.pid
      ? appInfos.find((app) => app.pid === cachedWindow.pid)?.dest ?? null
      : null;
    return { activeWindow: cachedWindow, activeDest };
  }
  const limitedApps = appInfos.slice(0, 12);
  const roots = await Promise.all(
    limitedApps.map(async (app) => {
      const children = await readChildren(bus, app.dest, app.path);
      rootCache.set(app.dest, children);
      return { app, children: children.slice(0, 4) };
    })
  );
  const checks = roots.flatMap(({ app, children }) =>
    children.map(async ([dest, path]) => {
      const [roleRaw, states] = await Promise.all([
        readRoleName(bus, dest, path),
        readStates(bus, dest, path)
      ]);
      return { app, dest, path, roleRaw, states };
    })
  );
  const results = await Promise.all(checks);
  for (const entry of results) {
    if (mapAtspiRole(entry.roleRaw) !== 'window') continue;
    if (!entry.states.includes(STATE_ACTIVE)) continue;
    const [name, bounds] = await Promise.all([
      readStringProperty(bus, entry.dest, entry.path, ACCESSIBLE, 'Name'),
      readExtents(bus, entry.dest, entry.path)
    ]);
    if (!bounds) continue;
    const window: DesktopWindow = {
      id: `${entry.dest}:${entry.path}`,
      pid: entry.app.pid,
      title: name || 'Untitled window',
      app: entry.app.appName || 'Unknown app',
      bounds
    };
    activeWindowCache = { at: Date.now(), window };
    return { activeWindow: window, activeDest: entry.app.dest };
  }
  activeWindowCache = { at: Date.now(), window: null };
  return { activeWindow: null, activeDest: null };
}

export async function probeActiveWindow(): Promise<DesktopWindow | null> {
  if (activeWindowCache && Date.now() - activeWindowCache.at <= ACTIVE_CACHE_MS) {
    return activeWindowCache.window;
  }
  const result = await observeAccessibility({ timeBudgetMs: 700, maxNodes: 120, maxTargets: 12 });
  return result.activeWindow ?? null;
}

export async function observeAccessibility(
  options: AccessibilityOptions = {}
): Promise<AccessibilityResult> {
  if (Date.now() < cooldownUntil) {
    return {
      status: 'unavailable',
      targets: [],
      notice: cooldownNotice || 'Accessibility is temporarily unavailable; using OCR fallback only.'
    };
  }

  const started = Date.now();
  const timeBudgetMs = options.timeBudgetMs ?? 2400;
  const maxNodes = options.maxNodes ?? 320;
  const maxTargets = options.maxTargets ?? 90;
  const activePid = options.activePid ?? null;
  const excludedPids = new Set(options.excludePids ?? []);
  const excludeApps = new Set(
    (options.excludeApps ?? ['lumen']).map((name) => normalizeText(name))
  );

  let bus!: MessageBus;
  let registryApps!: Array<[string, string]>;
  try {
    const address = await resolveA11yAddress();
    bus = getA11yBus(address);
    const rootBody = await withTimeout(
      dbusCall(bus, REGISTRY_SERVICE, REGISTRY_PATH, ACCESSIBLE, 'GetChildren', '', [], 1600),
      1900,
      'AT-SPI registry'
    );
    registryApps = parseChildren(rootBody[0]);
  } catch (error) {
    const notice = describeBusError(error);
    dropA11yBus();
    cooldownUntil = Date.now() + BUS_COOLDOWN_MS;
    cooldownNotice = notice;
    return { status: 'unavailable', targets: [], notice };
  }

  if (registryApps.length === 0) {
    return {
      status: 'empty',
      targets: [],
      notice: 'No accessibility applications are registered; using OCR fallback.'
    };
  }

  const appInfos: AppInfo[] = [];
  const appPairs = registryApps.slice(0, 24);
  const infoResults = await Promise.all(
    appPairs.map(async ([dest, path]) => {
      const [name, pid] = await Promise.all([
        readStringProperty(bus, dest, path, ACCESSIBLE, 'Name'),
        readApplicationPid(bus, dest, path)
      ]);
      return { dest, path, appName: name, pid } satisfies AppInfo;
    })
  );
  for (const info of infoResults) {
    if (info.pid !== null && excludedPids.has(info.pid)) continue;
    if (info.appName && excludeApps.has(normalizeText(info.appName))) continue;
    appInfos.push(info);
  }
  appInfos.sort((a, b) => {
    const aActive = activePid !== null && a.pid === activePid ? 1 : 0;
    const bActive = activePid !== null && b.pid === activePid ? 1 : 0;
    return bActive - aActive;
  });

  if (appInfos.length === 0) {
    return {
      status: 'empty',
      targets: [],
      notice: 'No accessible applications beyond Lumen were found; using OCR fallback only.'
    };
  }

  const targets: ResolvedTarget[] = [];
  const visited = new Set<string>();
  let visitedNodes = 0;
  let truncated = false;
  let activeWindow: DesktopWindow | null =
    activePid === null ? activeWindowCache?.window ?? null : null;
  let activeDest: string | null = null;
  const rootCache = new Map<string, Array<[string, string]>>();
  if (activePid === null) {
    const discovered = await discoverActiveWindow(bus, appInfos, rootCache);
    activeWindow = discovered.activeWindow;
    activeDest = discovered.activeDest;
    if (activeDest) {
      appInfos.sort((a, b) =>
        a.dest === activeDest ? -1 : b.dest === activeDest ? 1 : 0
      );
    }
  }

  const rolePriority = (role: ResolvedTarget['role']): number => {
    if (role === 'window') return 100;
    if (role === 'button' || role === 'link' || role === 'menuItem') return 85;
    if (
      role === 'textField' ||
      role === 'checkbox' ||
      role === 'radio' ||
      role === 'tab' ||
      role === 'comboBox' ||
      role === 'listItem'
    ) {
      return 80;
    }
    if (role === 'scrollBar') return 55;
    if (role === 'other') return 30;
    return 10;
  };

  for (let appIndex = 0; appIndex < appInfos.length; appIndex += 1) {
    const app = appInfos[appIndex];
    const remainingApps = Math.max(1, appInfos.length - appIndex);
    const remainingTime = timeBudgetMs - (Date.now() - started);
    if (targets.length >= maxTargets || remainingTime <= 0) {
      truncated = true;
      break;
    }
    if (visitedNodes >= maxNodes) {
      truncated = true;
      break;
    }
    const isActiveApp = activePid !== null && app.pid === activePid;
    const activeFactor = isActiveApp ? 1.5 : 1;
    const shareBase = Math.floor(remainingTime / remainingApps);
    const share = Math.max(200, Math.floor(shareBase * activeFactor));
    const appDeadline = Date.now() + Math.min(remainingTime, share);
    const nodeShare = Math.max(
      30,
      Math.floor(Math.floor((maxNodes - visitedNodes) / remainingApps) * activeFactor)
    );
    const appNodeLimit = Math.min(maxNodes - visitedNodes, nodeShare);
    const targetShare = Math.max(
      5,
      Math.floor(Math.floor((maxTargets - targets.length) / remainingApps) * activeFactor)
    );
    let appTargetLimit = Math.max(4, Math.min(30, targetShare));
    const appLabel = app.appName || 'Unknown app';
    const rootChildren = rootCache.get(app.dest) ?? (await readChildren(bus, app.dest, app.path));
    const queue: QueueItem[] = rootChildren.map(([dest, path]) => ({
      dest,
      path,
      depth: 1
    }));
    let appNodes = 0;
    const appCandidates: ResolvedTarget[] = [];

    while (queue.length > 0) {
      if (visitedNodes >= maxNodes || appNodes >= appNodeLimit || queue.length > 600) {
        truncated = true;
        break;
      }
      if (Date.now() > appDeadline || Date.now() - started > timeBudgetMs) {
        truncated = true;
        break;
      }
      const item = queue.shift();
      if (!item) break;
      const key = `${item.dest}\u0000${item.path}`;
      if (visited.has(key)) continue;
      visited.add(key);
      visitedNodes += 1;
      appNodes += 1;
      if (item.depth > 10) continue;

      const [nameValue, descValue, roleRaw, states, bounds] = await Promise.all([
        readStringProperty(bus, item.dest, item.path, ACCESSIBLE, 'Name'),
        readStringProperty(bus, item.dest, item.path, ACCESSIBLE, 'Description'),
        readRoleName(bus, item.dest, item.path),
        readStates(bus, item.dest, item.path),
        readExtents(bus, item.dest, item.path)
      ]);
      if (states.includes(STATE_DEFUNCT) || states.includes(STATE_STALE)) continue;
      const semanticRole = mapAtspiRole(roleRaw);
      const showing = states.includes(STATE_SHOWING);
      const visible = states.includes(STATE_VISIBLE);
      const windowName =
        semanticRole === 'window' && nameValue ? truncate(nameValue, 160) : item.windowName;
      const label = nameValue || descValue;

      if (semanticRole === 'window' && states.includes(STATE_ACTIVE) && bounds) {
        const detected: DesktopWindow = {
          id: `${item.dest}:${item.path}`,
          pid: app.pid,
          title: nameValue || 'Untitled window',
          app: appLabel,
          bounds
        };
        if (!activeWindow || activeWindow.id !== detected.id) {
          activeWindow = detected;
          activeWindowCache = { at: Date.now(), window: detected };
        }
      }

      if (showing && visible && bounds && item.depth > 0 && label.length >= 1) {
        appCandidates.push({
          role: semanticRole,
          rawRole: roleRaw,
          label: truncate(label, 160),
          text: descValue && descValue !== label ? truncate(descValue, 200) : undefined,
          app: appLabel,
          window: windowName,
          pid: app.pid,
          bounds,
          source: 'accessibility',
          confidence: 0.9,
          enabled: states.length > 0 ? states.includes(STATE_ENABLED) : undefined,
          focused: states.includes(STATE_FOCUSED) || undefined,
          selected: states.includes(STATE_SELECTED) || undefined,
          checked:
            semanticRole === 'checkbox' || semanticRole === 'radio'
              ? states.includes(STATE_CHECKED)
              : undefined
        });
      }

      const rawRoleLower = roleRaw.trim().toLowerCase();
      const isLeaf = LEAF_ROLES.has(rawRoleLower);
      if (!isLeaf && item.depth < 10 && (item.depth === 0 || showing)) {
        const children = await readChildren(bus, item.dest, item.path);
        for (const [dest, path] of children) {
          queue.push({
            dest,
            path,
            depth: item.depth + 1,
            windowName
          });
        }
      }
    }

    appCandidates.sort(
      (a, b) =>
        rolePriority(b.role) - rolePriority(a.role) ||
        a.bounds.y - b.bounds.y ||
        a.bounds.x - b.bounds.x
    );
    for (const candidate of appCandidates) {
      if (targets.length >= maxTargets) {
        truncated = true;
        break;
      }
      if (appTargetLimit <= 0) break;
      targets.push(candidate);
      appTargetLimit -= 1;
    }
  }

  if (targets.length === 0) {
    return {
      status: 'empty',
      targets: [],
      activeWindow,
      notice: truncated
        ? 'Accessibility scan reached its limit before finding visible targets; using OCR fallback.'
        : 'The accessibility tree exposed no visible named targets; using OCR fallback.'
    };
  }

  targets.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  return { status: 'ready', targets, activeWindow };
}

export function closeAccessibility(): void {
  dropA11yBus();
  if (helperBus) {
    try {
      helperBus.disconnect();
    } catch {
      // Already disconnected.
    }
  }
  helperBus = null;
  cooldownUntil = 0;
  cooldownNotice = '';
  activeWindowCache = null;
}
