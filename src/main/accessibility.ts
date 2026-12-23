import { Message, sessionBus, type MessageBus } from 'dbus-next';
import type { Rect, ResolvedTarget } from '../shared/types';
import { mapAtspiRole } from '../shared/atspi';
import { normalizeText, truncate } from '../shared/targets';

const ACCESSIBLE = 'org.a11y.atspi.Accessible';
const COMPONENT = 'org.a11y.atspi.Component';
const APPLICATION = 'org.a11y.atspi.Application';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const A11Y_BUS_SERVICE = 'org.a11y.Bus';
const A11Y_BUS_PATH = '/org/a11y/bus';
const REGISTRY_SERVICE = 'org.a11y.atspi.Registry';
const REGISTRY_PATH = '/org/a11y/atspi/accessible/root';

const STATE_SHOWING = 25;
const STATE_VISIBLE = 30;
const BUS_COOLDOWN_MS = 15_000;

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
  notice?: string;
}

let helperBus: MessageBus | null = null;
let a11yBus: MessageBus | null = null;
let a11yAddress: string | null = null;
let cooldownUntil = 0;
let cooldownNotice = '';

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
    return Array.isArray(body[0])
      ? body[0].filter((state): state is number => typeof state === 'number')
      : [];
  } catch {
    return [];
  }
}

async function readExtents(bus: MessageBus, destination: string, path: string): Promise<Rect | null> {
  try {
    const body = await dbusCall(bus, destination, path, COMPONENT, 'GetExtents', 'i', [0], 700);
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
  const timeBudgetMs = options.timeBudgetMs ?? 2000;
  const maxNodes = options.maxNodes ?? 220;
  const maxTargets = options.maxTargets ?? 60;
  const activePid = options.activePid ?? null;
  const excludedPids = new Set(options.excludePids ?? []);
  const excludeApps = new Set(
    (options.excludeApps ?? ['lumen', 'electron']).map((name) => normalizeText(name))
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
  const appPairs = registryApps.slice(0, 12);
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

  for (const app of appInfos) {
    if (targets.length >= maxTargets || Date.now() - started > timeBudgetMs) {
      truncated = true;
      break;
    }
    const appLabel = app.appName || 'Unknown app';
    const rootChildren = await readChildren(bus, app.dest, app.path);
    const queue: QueueItem[] = rootChildren.map(([dest, path]) => ({
      dest,
      path,
      depth: 1
    }));
    let appNodes = 0;

    while (queue.length > 0) {
      if (targets.length >= maxTargets) {
        truncated = true;
        break;
      }
      if (
        Date.now() - started > timeBudgetMs ||
        visitedNodes >= maxNodes ||
        appNodes >= 140 ||
        queue.length > 600
      ) {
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
      const semanticRole = mapAtspiRole(roleRaw);
      const showing = states.includes(STATE_SHOWING);
      const visible = states.includes(STATE_VISIBLE);
      const windowName =
        semanticRole === 'window' && nameValue ? truncate(nameValue, 160) : item.windowName;
      const label = nameValue || descValue;

      if (showing && visible && bounds && item.depth > 0 && label.length >= 1) {
        if (targets.length < maxTargets) {
          targets.push({
            role: semanticRole,
            rawRole: roleRaw,
            label: truncate(label, 160),
            text: descValue && descValue !== label ? truncate(descValue, 200) : undefined,
            app: appLabel,
            window: windowName,
            bounds,
            source: 'accessibility',
            confidence: 0.9
          });
        }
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
  }

  if (targets.length === 0) {
    return {
      status: 'empty',
      targets: [],
      notice: truncated
        ? 'Accessibility scan reached its limit before finding visible targets; using OCR fallback.'
        : 'The accessibility tree exposed no visible named targets; using OCR fallback.'
    };
  }

  targets.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  return { status: 'ready', targets };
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
}
