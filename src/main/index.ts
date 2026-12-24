import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  ipcMain,
  Menu,
  screen,
  session,
  shell
} from 'electron';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { OverlayController } from './overlay';
import { SettingsStore, defaultSettings } from './settings';
import { registerShortcuts, unregisterShortcuts } from './shortcuts';
import { XdotoolDriver } from './driver/xdotool';
import { YdotoolDriver } from './driver/ydotool';
import { FixtureDriver } from './driver/fixture';
import type { ComputerDriver } from './driver/types';
import {
  desktopObservationSchema,
  customProviderConnectionSchema,
  customProviderProfileSchema,
  overlayStateSchema,
  planStepSchema,
  replanContextSchema,
  semanticTargetSchema,
  settingsSchema
} from '../shared/schemas';
import type {
  DesktopObservation,
  DesktopWindow,
  DiagnosticLevel,
  LivePerceptionState,
  Plan,
  RealTestPlannerSelection,
  RealTestResult,
  Rect,
  ReplanContext,
  ResolvedTarget,
  SemanticTarget,
  Settings
} from '../shared/types';
import { isRealTestId } from '../shared/realTests';
import { describeTarget, normalizeText, truncate } from '../shared/targets';
import { requestGeminiPlan } from '../shared/geminiProvider';
import { listOpenCodeModels, requestOpenCodePlan } from '../shared/opencodeProvider';
import { requestCustomProviderPlan, testCustomProvider } from '../shared/customProvider';
import { DEFAULT_UPDATE_FEED_BASE } from '../shared/updates';
import { ActionExecutor } from './actions';
import { closeAccessibility } from './accessibility';
import { observeDesktop, invalidateObservationCache, scratchResolvedTarget } from './observe';
import { UpdateManager } from './updateManager';
import { GEMINI_LIVE_WS_BASE, VoiceSession } from './voice';
import { LiveCaptureService, type CaptureAccess } from './liveCapture';
import { detectPlatformSession, getPlatformActiveWindow } from './platform';
import { getSwayWindowByPid, runSwayCommand, swaySocketPath } from './sway';
import { focusWindowForTarget } from './windowFocus';
import type { WindowFocusTarget } from '../shared/windowing';
import { DiagnosticLog } from './diagnostics';
import { ocrImage } from './ocr';
import { runRealTest, type DialogHandle, type RealTestContext } from './realTests';

function findExecutableOnPath(name: string): boolean {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    try {
      if (existsSync(path.join(directory, name))) return true;
    } catch {
      // Ignore unreadable PATH entries.
    }
  }
  return false;
}

const nativeWayland =
  process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY);
if (process.platform === 'linux') {
  if (nativeWayland && process.env.LUMEN_FORCE_X11 !== '1') {
    const forcedWayland =
      process.env.LUMEN_FORCE_WAYLAND === '1' ||
      process.env.LUMEN_PLATFORM?.trim().toLowerCase() === 'wayland' ||
      process.env.LUMEN_DRIVER === 'ydotool';
    const ydotoolSocket = process.env.YDOTOOL_SOCKET?.trim() || '/tmp/.ydotool_socket';
    const canUseX11 = Boolean(process.env.DISPLAY);
    const nativeReady =
      forcedWayland ||
      !canUseX11 ||
      (process.env.LUMEN_DRIVER !== 'fixture' &&
        findExecutableOnPath('ydotool') &&
        existsSync(ydotoolSocket));
    if (nativeReady) {
      app.commandLine.appendSwitch('ozone-platform', 'wayland');
    } else {
      app.commandLine.appendSwitch('ozone-platform', 'x11');
      if (!process.env.LUMEN_PLATFORM) process.env.LUMEN_PLATFORM = 'x11';
    }
  } else {
    app.commandLine.appendSwitch('ozone-platform', 'x11');
    if (nativeWayland && !process.env.LUMEN_PLATFORM) process.env.LUMEN_PLATFORM = 'x11';
  }
  app.commandLine.appendSwitch('enable-transparent-visuals');
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.env.LUMEN_E2E === '1') {
  app.disableHardwareAcceleration();
}
app.setName('Lumen');
if (process.env.LUMEN_USER_DATA_DIR) {
  try {
    app.setPath('userData', path.resolve(process.env.LUMEN_USER_DATA_DIR));
  } catch {
    // Keep the default userData path if the override is invalid.
  }
}

let mainWindow: BrowserWindow | null = null;
let overlay: OverlayController | null = null;
let capture: LiveCaptureService | null = null;
let settingsStore: SettingsStore | null = null;
let updateManager: UpdateManager | null = null;
let lastLoggedUpdateState = '';
let voiceSession: VoiceSession | null = null;
let autoUpdateTimer: NodeJS.Timeout | null = null;
let currentSettings: Settings = defaultSettings();
let ownWindowBoundsCache: Rect | null = null;
let lastExternalWindow: DesktopWindow | null = null;
let diagnostics: DiagnosticLog | null = null;
let syntheticTargets: ResolvedTarget[] = [];
let realTestRunning = false;
let cachedDialogTool: DialogTool | null | undefined;

type DialogTool = 'zenity' | 'gtk' | 'tk';
const execFileAsync = promisify(execFile);

function diag(
  level: DiagnosticLevel,
  category: string,
  message: string,
  data?: string
): void {
  diagnostics?.log(level, category, message, data);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function collectSecrets(settings: Settings): string[] {
  const secrets: string[] = [];
  if (settings.geminiApiKey) secrets.push(settings.geminiApiKey);
  if (settings.opencodeApiKey) secrets.push(settings.opencodeApiKey);
  for (const profile of settings.customProviders) {
    if (profile.apiKey) secrets.push(profile.apiKey);
    for (const value of Object.values(profile.headers ?? {})) {
      if (value) secrets.push(value);
    }
  }
  for (const name of ['GEMINI_API_KEY', 'OPENCODE_API_KEY']) {
    const value = process.env[name];
    if (value) secrets.push(value);
  }
  return secrets;
}

const xdotoolDriver = new XdotoolDriver();
const ydotoolDriver = new YdotoolDriver();
const fixtureDriver = new FixtureDriver();

const idlePerceptionState: LivePerceptionState = {
  status: 'idle',
  backend: 'fixture',
  platform: 'fixture',
  fps: 0,
  targetFps: 30,
  frameAgeMs: 0,
  droppedFrames: 0,
  changeSequence: 0,
  lastChangeAt: null,
  lastFrameAt: null,
  changeRatio: 0,
  overlaySupported: false
};

const captureAccess: CaptureAccess = {
  snapshot: async () => {
    if (!capture) throw new Error('Capture service is not ready.');
    return capture.snapshot();
  },
  snapshotAfter: async (since: number, timeoutMs?: number) => {
    if (!capture) throw new Error('Capture service is not ready.');
    return capture.snapshotAfter(since, timeoutMs);
  },
  state: () => capture?.state() ?? idlePerceptionState
};

function disposeVoice(): void {
  voiceSession?.stop();
  voiceSession = null;
}

function preloadPath(): string {
  return path.join(__dirname, '../preload/index.js');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isFixtureCapture(): boolean {
  if (process.env.LUMEN_CAPTURE === 'fixture') return true;
  if (process.env.LUMEN_CAPTURE === 'screen') return false;
  return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

function applyEnvOverrides(settings: Settings): Settings {
  const provider = process.env.LUMEN_PROVIDER;
  if (
    provider === 'scripted' ||
    provider === 'gemini' ||
    provider === 'opencode' ||
    provider === 'custom'
  ) {
    return { ...settings, provider };
  }
  return settings;
}

let driverCache: { key: string; driver: ComputerDriver; at: number } | null = null;

async function resolveDriver(requested: Settings['driver']): Promise<ComputerDriver> {
  const forceFixture = process.env.LUMEN_DRIVER === 'fixture';
  if (forceFixture) return fixtureDriver;
  if (requested === 'fixture') return fixtureDriver;
  const platform = detectPlatformSession();
  const cacheKey = `${requested}|${platform}|${process.env.DISPLAY ?? ''}|${
    process.env.WAYLAND_DISPLAY ?? ''
  }|${process.env.YDOTOOL_SOCKET ?? ''}`;
  if (driverCache && driverCache.key === cacheKey && Date.now() - driverCache.at < 30_000) {
    return driverCache.driver;
  }
  let resolved: ComputerDriver = fixtureDriver;
  const wantYdotool = requested === 'ydotool' || (requested === 'auto' && platform === 'wayland');
  if (wantYdotool && (await ydotoolDriver.isAvailable())) resolved = ydotoolDriver;
  else {
    const wantXdotool = requested === 'xdotool' || requested === 'auto';
    if (wantXdotool && (await xdotoolDriver.isAvailable())) resolved = xdotoolDriver;
  }
  if (resolved.name === 'fixture') {
    diag(
      'warn',
      'driver',
      'No real input driver is available (xdotool or ydotool); actions will be simulated by the fixture driver.'
    );
  }
  driverCache = { key: cacheKey, driver: resolved, at: Date.now() };
  return resolved;
}

async function resolveOwnWindowBounds(): Promise<Rect | null> {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  if (detectPlatformSession() === 'wayland' && swaySocketPath()) {
    // Wayland clients cannot know their own screen position; trust only the
    // sway compositor's geometry when it is available.
    const swayWindow = await getSwayWindowByPid(process.pid, mainWindow.getTitle()).catch(
      () => null
    );
    ownWindowBoundsCache = swayWindow ? swayWindow.bounds : null;
    return ownWindowBoundsCache;
  }
  if (!mainWindow.isVisible()) return null;
  const bounds = mainWindow.getBounds();
  ownWindowBoundsCache = bounds;
  return bounds;
}

function ownProcessIds(): Set<number> {
  const ids = new Set<number>([process.pid]);
  try {
    for (const metric of app.getAppMetrics()) ids.add(metric.pid);
  } catch {
    // Process metrics are best effort; process.pid still excludes the main process.
  }
  return ids;
}

async function ownWindowIsActive(ownPids: Set<number>): Promise<boolean> {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const active = await getPlatformActiveWindow().catch(() => null);
  if (!active) return false;
  if (active.pid !== null && ownPids.has(active.pid)) return true;
  try {
    if (active.title && active.title === mainWindow.getTitle()) return true;
  } catch {
    // Ignore a closing window.
  }
  return false;
}

function ownWindowTitles(): string[] {
  const titles = new Set<string>(['Lumen', 'Lumen — desktop control', 'Lumen capture worker']);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const current = mainWindow.getTitle();
      if (current) titles.add(current);
    } catch {
      // Ignore a closing window.
    }
  }
  return [...titles];
}

async function observeForApp(options: {
  profile?: 'full' | 'fast';
  targetHint?: SemanticTarget | null;
} = {}): Promise<DesktopObservation> {
  const observeStarted = Date.now();
  const fixture = isFixtureCapture();
  const profile = options.profile ?? 'full';
  const platform = detectPlatformSession();
  const ownPids = ownProcessIds();
  let temporarilyHidden = false;
  let hiddenAt = 0;
  if (
    !fixture &&
    platform === 'x11' &&
    profile === 'full' &&
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible()
  ) {
    const ownActive = await ownWindowIsActive(ownPids);
    if (ownActive) {
      try {
        hiddenAt = Date.now();
        invalidateObservationCache();
        mainWindow.hide();
        temporarilyHidden = true;
        await delay(100);
      } catch {
        temporarilyHidden = false;
      }
    }
  }
  try {
    const excludeRect = temporarilyHidden
      ? null
      : !fixture
        ? await resolveOwnWindowBounds()
        : null;
    const observation = await observeDesktop({
      fixture,
      excludeRect,
      excludePids: [...ownPids],
      capture: capture ?? undefined,
      profile: options.profile,
      targetHint: options.targetHint ?? null,
      freshAfter: temporarilyHidden ? hiddenAt : undefined,
      extraTargets: syntheticTargets,
      excludeWindowTitles: ownWindowTitles()
    });
    if (
      observation.activeWindow &&
      !(
        observation.activeWindow.pid !== null &&
        ownPids.has(observation.activeWindow.pid)
      )
    ) {
      lastExternalWindow = observation.activeWindow;
    }
    const accessibilityCount = observation.targets.filter(
      (target) => target.source === 'accessibility'
    ).length;
    const activeLabel = observation.activeWindow
      ? `${truncate(observation.activeWindow.title, 60)} (${observation.activeWindow.app})`
      : 'no active window';
    diag(
      'debug',
      'observe',
      `Observed ${activeLabel}: ${observation.targets.length} targets (${accessibilityCount} accessibility, ${
        observation.targets.length - accessibilityCount
      } OCR); accessibility ${observation.accessibility}, OCR ${observation.ocr}; ${Date.now() - observeStarted}ms.`,
      observation.notice ? `notice: ${observation.notice}` : undefined
    );
    if (observation.notice) diag('warn', 'observe', `Observation note: ${observation.notice}`);
    return observation;
  } finally {
    if (temporarilyHidden && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.showInactive();
    }
  }
}

async function focusWindowForApp(
  target: WindowFocusTarget
): Promise<{ ok: boolean; detail: string }> {
  return focusWindowForTarget(target, { ownPids: [...ownProcessIds()] });
}

async function focusLastExternalWindowForApp(): Promise<{ ok: boolean; detail: string }> {
  if (!lastExternalWindow) {
    return { ok: false, detail: 'No previously focused app window is known yet.' };
  }
  return focusWindowForApp({
    app: lastExternalWindow.app,
    window: lastExternalWindow.title,
    pid: lastExternalWindow.pid,
    bounds: lastExternalWindow.bounds
  });
}

function scratchTargetForApp() {
  const bounds =
    detectPlatformSession() === 'wayland' && ownWindowBoundsCache
      ? ownWindowBoundsCache
      : mainWindow && !mainWindow.isDestroyed()
        ? mainWindow.getContentBounds()
        : screen.getPrimaryDisplay().bounds;
  return scratchResolvedTarget(bounds);
}

const actionExecutor = new ActionExecutor({
  getDriver: () => resolveDriver(currentSettings.driver),
  observe: observeForApp,
  invalidateObservation: invalidateObservationCache,
  focusScratch,
  focusWindow: focusWindowForApp,
  focusLastExternalWindow: focusLastExternalWindowForApp,
  scratchTarget: scratchTargetForApp,
  capture: () => captureAccess,
  log: (level, category, message, data) => diag(level, category, message, data)
});

function updateTargetPath(): string | null {
  const explicit = process.env.LUMEN_UPDATE_TARGET?.trim();
  if (explicit) return path.resolve(explicit);
  const appImage = process.env.APPIMAGE?.trim();
  return appImage ? path.resolve(appImage) : null;
}

function relaunchForUpdate(executablePath: string): void {
  if (process.env.LUMEN_UPDATE_NO_RELAUNCH === '1') return;
  try {
    const child = spawn(executablePath, [], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Fall through to quit so the next manual launch can pick up the update.
  }
  setTimeout(() => app.quit(), 150);
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'Lumen',
    backgroundColor: '#0f1413',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  let shown = false;
  const showMainWindow = (): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };
  win.once('ready-to-show', showMainWindow);
  // Some native Wayland sessions never paint a hidden window, so
  // ready-to-show may not fire until the window has been shown once.
  win.webContents.once('did-finish-load', () => {
    setTimeout(showMainWindow, 200);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('did-finish-load', () => {
    if (mainWindow === win) updateManager?.markWindowLoaded();
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (mainWindow === win && isMainFrame !== false) {
      updateManager?.markWindowLoadFailed(
        `main window failed to load (${errorDescription || errorCode})`
      );
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    if (mainWindow === win) {
      updateManager?.markWindowLoadFailed(`renderer process gone (${details.reason})`);
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      ownWindowBoundsCache = null;
    }
    capture?.stop();
    disposeVoice();
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  return win;
}

function sendSessionCommand(command: 'toggle' | 'stop'): void {
  mainWindow?.webContents.send('session:command', command);
}

async function focusScratch(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  if (detectPlatformSession() === 'wayland' && swaySocketPath()) {
    // Wayland compositors may ignore client-side focus requests; ask sway to
    // focus Lumen directly so ydotool keystrokes reach the scratch field.
    const own = await getSwayWindowByPid(process.pid, mainWindow.getTitle()).catch(() => null);
    if (own) {
      await runSwayCommand(`[con_id=${own.id}] focus`).catch(() => false);
    }
  }
  mainWindow.focus();
  mainWindow.webContents.focus();
  mainWindow.webContents.send('focus-scratch');
  await delay(80);
}

async function revealMainWindow(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (detectPlatformSession() === 'wayland' && swaySocketPath()) {
    const own = await getSwayWindowByPid(process.pid, mainWindow.getTitle()).catch(() => null);
    if (own) {
      await runSwayCommand(`[con_id=${own.id}] focus`).catch(() => false);
    }
  }
  mainWindow.focus();
}

async function dispatchView(view: 'session' | 'settings' | 'tests'): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    await mainWindow.webContents.executeJavaScript(
      `window.dispatchEvent(new CustomEvent('lumen:set-view', { detail: ${JSON.stringify(view)} }));`,
      true
    );
  } catch {
    // The renderer may not be ready yet.
  }
}

async function runInRenderer<T>(code: string, fallback: T): Promise<T> {
  if (!mainWindow || mainWindow.isDestroyed()) return fallback;
  try {
    return (await mainWindow.webContents.executeJavaScript(code, true)) as T;
  } catch {
    return fallback;
  }
}

interface ClickTargetDom {
  count: number;
  rect: { left: number; top: number; width: number; height: number } | null;
}

async function readScratchField(): Promise<string> {
  const value = await runInRenderer<unknown>(
    `(() => { const el = document.querySelector('[data-testid="scratch"]'); return el && typeof el.value === 'string' ? el.value : ''; })()`,
    ''
  );
  return typeof value === 'string' ? value : '';
}

async function clearScratchField(): Promise<void> {
  await runInRenderer<boolean>(
    `(() => {
      const el = document.querySelector('[data-testid="scratch"]');
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
    false
  );
}

async function findClickTargetOnScreen(): Promise<Rect | null> {
  try {
    const shot = await captureAccess.snapshotAfter(Date.now() - 80, 900);
    const ocr = await ocrImage(shot.image);
    if (ocr.status !== 'ready') return null;
    const matches = ocr.targets.filter((target) => {
      const label = normalizeText(target.label);
      if (!label || label.startsWith('safe')) return false;
      return (
        label === 'click target' ||
        (label.length <= 24 && label.includes('click') && label.includes('target'))
      );
    });
    matches.sort(
      (a, b) =>
        b.bounds.y + b.bounds.height / 2 - (a.bounds.y + a.bounds.height / 2) ||
        b.bounds.x - a.bounds.x
    );
    const match = matches[0];
    if (!match) return null;
    const display = screen.getPrimaryDisplay().bounds;
    const scaleX = display.width / Math.max(1, shot.width);
    const scaleY = display.height / Math.max(1, shot.height);
    return {
      x: Math.round(display.x + match.bounds.x * scaleX),
      y: Math.round(display.y + match.bounds.y * scaleY),
      width: Math.max(1, Math.round(match.bounds.width * scaleX)),
      height: Math.max(1, Math.round(match.bounds.height * scaleY))
    };
  } catch {
    return null;
  }
}

async function readClickTargetState(
  accurate = false
): Promise<{ count: number; bounds: Rect | null }> {
  const dom = await runInRenderer<ClickTargetDom>(
    `(() => {
      const el = document.querySelector('[data-testid="real-test-click-target"]');
      if (!el) return { count: 0, rect: null };
      const count = Number(el.getAttribute('data-click-count') || '0');
      const r = el.getBoundingClientRect();
      return { count: Number.isFinite(count) ? count : 0, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
    })()`,
    { count: 0, rect: null }
  );
  if (accurate) {
    const screenBounds = await findClickTargetOnScreen();
    if (screenBounds) {
      diag('debug', 'real-test', 'Located the Click target button from a fresh screenshot.');
      return { count: dom.count, bounds: screenBounds };
    }
    diag(
      'debug',
      'real-test',
      'Screenshot OCR did not locate Click target; using the window geometry fallback.'
    );
  }
  const rect = dom.rect;
  if (!rect || rect.width < 4 || rect.height < 4) {
    return { count: dom.count, bounds: null };
  }
  if (!mainWindow || mainWindow.isDestroyed()) return { count: dom.count, bounds: null };
  try {
    const content = mainWindow.getContentBounds();
    let originX = content.x;
    let originY = content.y;
    if (detectPlatformSession() === 'wayland' && ownWindowBoundsCache) {
      const local = mainWindow.getBounds();
      originX = ownWindowBoundsCache.x + (content.x - local.x);
      originY = ownWindowBoundsCache.y + (content.y - local.y);
    }
    return {
      count: dom.count,
      bounds: {
        x: Math.round(originX + rect.left),
        y: Math.round(originY + rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    };
  } catch {
    return { count: dom.count, bounds: null };
  }
}

async function prepareTestsPage(): Promise<void> {
  await dispatchView('tests');
  await delay(100);
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const rect = await runInRenderer<{ width: number; height: number } | null>(
      `(() => {
        const el = document.querySelector('[data-testid="real-test-click-target"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height };
      })()`,
      null
    );
    if (rect && rect.width > 4 && rect.height > 4) break;
    await delay(60);
  }
  await runInRenderer<boolean>(
    `(() => {
      const el = document.querySelector('[data-testid="real-test-click-target"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      return true;
    })()`,
    false
  );
  await delay(80);
  await revealMainWindow();
  await delay(120);
}

async function ensureCaptureStarted(): Promise<void> {
  if (!capture) throw new Error('Capture service is not ready.');
  const state = capture.state();
  if (
    state.status === 'live' ||
    state.status === 'starting' ||
    state.status === 'degraded' ||
    state.lastFrameAt
  ) {
    return;
  }
  const requested = process.env.LUMEN_CAPTURE === 'fixture' ? 'fixture' : 'auto';
  const result = capture.start(requested);
  diag(result.ok ? 'info' : 'warn', 'capture', `Capture start: ${result.detail}`);
  if (!result.ok) throw new Error(result.detail);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = capture.state();
    if (
      current.status === 'live' ||
      current.status === 'degraded' ||
      current.status === 'error' ||
      current.lastFrameAt
    ) {
      break;
    }
    await delay(120);
  }
}

async function detectDialogTool(): Promise<DialogTool | null> {
  if (cachedDialogTool !== undefined) return cachedDialogTool;
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    cachedDialogTool = null;
    return null;
  }
  const canRun = async (command: string, args: string[]): Promise<boolean> => {
    try {
      await execFileAsync(command, args, { timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  };
  if (await canRun('zenity', ['--version'])) {
    cachedDialogTool = 'zenity';
  } else if (
    await canRun('python3', [
      '-c',
      "import gi; gi.require_version('Gtk', '3.0'); from gi.repository import Gtk"
    ])
  ) {
    cachedDialogTool = 'gtk';
  } else if (
    process.env.DISPLAY &&
    (await canRun('python3', ['-c', 'import tkinter']))
  ) {
    cachedDialogTool = 'tk';
  } else {
    cachedDialogTool = null;
  }
  return cachedDialogTool;
}

const GTK_DIALOG_SCRIPT = [
  'import sys, gi',
  "gi.require_version('Gtk', '3.0')",
  'from gi.repository import Gtk',
  'w = Gtk.Window(title=sys.argv[1])',
  'w.set_default_size(340, 140)',
  "w.connect('destroy', Gtk.main_quit)",
  'box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)',
  'label = Gtk.Label(label=sys.argv[2])',
  'box.pack_start(label, True, True, 0)',
  "button = Gtk.Button(label='OK')",
  "button.connect('clicked', lambda *_: w.destroy())",
  'box.pack_start(button, False, False, 0)',
  'w.add(box)',
  'w.show_all()',
  'Gtk.main()'
].join('\n');

const TK_DIALOG_SCRIPT = [
  'import sys, tkinter as tk',
  'root = tk.Tk()',
  'root.title(sys.argv[1])',
  'tk.Label(root, text=sys.argv[2]).pack(padx=18, pady=12)',
  "tk.Button(root, text='OK', command=root.destroy).pack(pady=10)",
  'root.mainloop()'
].join('\n');

async function launchDialog(title: string, marker: string): Promise<DialogHandle> {
  const noop = async (): Promise<void> => undefined;
  const tool = await detectDialogTool();
  if (!tool) {
    return {
      ok: false,
      detail:
        'No GUI dialog toolkit is available (install zenity, or Python 3 with GTK 3 or Tkinter). Skipped.',
      waitClosed: async () => false,
      close: noop
    };
  }
  let command = 'python3';
  let args = ['-c', GTK_DIALOG_SCRIPT, title, marker];
  if (tool === 'zenity') {
    command = 'zenity';
    args = ['--info', '--title', title, '--text', marker, '--ok-label', 'OK'];
  } else if (tool === 'tk') {
    args = ['-c', TK_DIALOG_SCRIPT, title, marker];
  }
  const dialogEnv =
    process.env.DISPLAY && tool !== 'tk'
      ? { ...process.env, GDK_BACKEND: 'x11' }
      : process.env;
  let exited = false;
  let exitCode: number | null = null;
  let spawnError = '';
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn(command, args, { stdio: 'ignore', env: dialogEnv });
  } catch (error) {
    return {
      ok: false,
      tool,
      detail: `Could not open the temporary dialog: ${errorMessage(error)}`,
      waitClosed: async () => false,
      close: noop
    };
  }
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
  });
  child.on('error', (error) => {
    spawnError = error.message;
    exited = true;
    exitCode = null;
  });
  diag('info', 'real-test', `Opened temporary dialog with ${tool}`, `title=${title}`);
  await delay(700);
  if (exited && exitCode !== 0) {
    return {
      ok: false,
      tool,
      detail: `The dialog helper exited early: ${spawnError || `code ${String(exitCode)}`}`,
      waitClosed: async () => false,
      close: noop
    };
  }
  return {
    ok: true,
    tool,
    detail: `Dialog opened with ${tool}.`,
    waitClosed: async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (!exited && Date.now() < deadline) await delay(100);
      return exited && exitCode === 0;
    },
    close: async () => {
      const proc = child;
      if (exited || !proc || proc.killed) return;
      try {
        proc.kill('SIGTERM');
      } catch {
        return;
      }
      const deadline = Date.now() + 1500;
      while (!exited && Date.now() < deadline) await delay(80);
      if (!exited) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // The process is already gone.
        }
      }
    }
  };
}

async function planForRealTest(
  planner: RealTestPlannerSelection,
  prompt: string,
  observation: DesktopObservation
): Promise<Plan> {
  const label =
    planner.provider === 'gemini'
      ? 'Gemini'
      : planner.provider === 'opencode'
        ? 'OpenCode Console'
        : planner.provider === 'custom'
          ? 'Custom provider'
          : 'Scripted';
  diag(
    'info',
    'planner',
    `${label} plan requested for a real-world test`,
    `${observation.targets.length} targets`
  );
  try {
    let plan: Plan;
    if (planner.provider === 'gemini') {
      const apiKey = currentSettings.geminiApiKey || process.env.GEMINI_API_KEY || '';
      plan = await requestGeminiPlan({ apiKey, prompt, observation });
    } else if (planner.provider === 'opencode') {
      const apiKey = currentSettings.opencodeApiKey || process.env.OPENCODE_API_KEY || '';
      plan = await requestOpenCodePlan({
        apiKey,
        prompt,
        observation,
        model: currentSettings.opencodeModel
      });
    } else if (planner.provider === 'custom') {
      const profile = currentSettings.customProviders.find(
        (entry) => entry.id === planner.profileId
      );
      if (!profile) {
        throw new Error('The selected custom provider profile was not found in saved settings.');
      }
      plan = await requestCustomProviderPlan({ profile, prompt, observation });
    } else {
      throw new Error(
        'Real-world tests need a live AI planner (Gemini, OpenCode, or custom). Scripted mode is not accepted.'
      );
    }
    diag(
      'info',
      'planner',
      `${label} plan received: ${plan.title}`,
      `${plan.steps.length} steps`
    );
    return plan;
  } catch (error) {
    diag('error', 'planner', `${label} plan failed: ${errorMessage(error)}`);
    throw error;
  }
}

function registerIpc(): void {
  ipcMain.handle('app:get-settings', async () => {
    currentSettings = applyEnvOverrides((await settingsStore?.load()) ?? currentSettings);
    if (diagnostics) diagnostics.setSecrets(collectSecrets(currentSettings));
    return currentSettings;
  });

  ipcMain.handle('settings:save', async (_event, input: unknown) => {
    const parsed = settingsSchema.parse(input) as Settings;
    currentSettings = applyEnvOverrides((await settingsStore?.save(parsed)) ?? parsed);
    if (diagnostics) diagnostics.setSecrets(collectSecrets(currentSettings));
    diag(
      'info',
      'settings',
      `Settings saved. Provider: ${currentSettings.provider}; mode: ${currentSettings.mode}; driver: ${currentSettings.driver}.`
    );
    updateManager?.setPreferences({
      channel: currentSettings.updateChannel,
      autoUpdate: currentSettings.autoUpdate
    });
    if (currentSettings.autoUpdate && process.env.LUMEN_UPDATE_DISABLED !== '1') {
      const state = updateManager?.getState();
      if (state && ['idle', 'up-to-date', 'error'].includes(state.phase)) {
        if (autoUpdateTimer) clearTimeout(autoUpdateTimer);
        autoUpdateTimer = setTimeout(() => {
          autoUpdateTimer = null;
          void updateManager?.runAutoUpdate().catch(() => undefined);
        }, 700);
      }
    }
    return currentSettings;
  });

  ipcMain.handle('capture:start', async () => {
    if (!capture) return { ok: false, detail: 'Capture service is not ready.' };
    const requested = process.env.LUMEN_CAPTURE === 'fixture' ? 'fixture' : 'auto';
    return capture.start(requested);
  });

  ipcMain.handle('capture:stop', async () => {
    capture?.stop();
    return { ok: true };
  });

  ipcMain.handle('perception:state', async () => capture?.state() ?? idlePerceptionState);

  ipcMain.handle('action:cancel', async () => {
    actionExecutor.cancelCurrent();
  });

  ipcMain.handle('overlay:update', async (_event, input: unknown) => {
    const state = overlayStateSchema.parse(input);
    await overlay?.update(state);
  });

  ipcMain.handle('window:show', async () => {
    await revealMainWindow();
  });

  ipcMain.handle('window:focus', async (_event, input: unknown) => {
    if (input === null || input === undefined) {
      return { ok: false, detail: 'No target window was provided.' };
    }
    const target = semanticTargetSchema.parse(input);
    if (!target.app && !target.window && target.role !== 'window') {
      return { ok: false, detail: 'That target has no app or window scope.' };
    }
    const result = await focusWindowForApp({
      app: target.app,
      window: target.window ?? (target.role === 'window' ? target.label : undefined),
      title: target.role === 'window' ? target.label : undefined
    });
    diag(
      result.ok ? 'info' : 'warn',
      'window',
      `Focus ${describeTarget(target)}: ${result.detail}`
    );
    return result;
  });

  ipcMain.handle('desktop:observe', async () => observeForApp());

  ipcMain.handle('target:resolve', async (_event, input: unknown) => {
    if (input === null || input === undefined) return null;
    const target = semanticTargetSchema.parse(input);
    const resolved = await actionExecutor.resolveTarget(target);
    diag(
      resolved ? 'debug' : 'warn',
      'target',
      resolved
        ? `Resolved ${describeTarget(target)} → "${truncate(resolved.label, 80)}" (${resolved.source}, ${Math.round(
            resolved.confidence * 100
          )}%)`
        : `Could not resolve ${describeTarget(target)}.`
    );
    return resolved;
  });

  ipcMain.handle('action:execute', async (_event, input: unknown) => {
    const step = planStepSchema.parse(input);
    const actionStarted = Date.now();
    diag(
      'info',
      'action',
      `Executing ${step.kind}: ${step.label}`,
      step.target ? `target: ${describeTarget(step.target)}` : undefined
    );
    try {
      const result = await actionExecutor.execute(step);
      const elapsed = Date.now() - actionStarted;
      diag(
        result.ok ? (result.verified ? 'info' : 'warn') : 'error',
        'action',
        `${step.kind} "${truncate(step.label, 80)}" ${
          result.ok ? (result.verified ? 'verified' : 'unverified') : 'failed'
        } in ${elapsed}ms: ${result.detail}`,
        result.target
          ? `at ${result.target.bounds.x},${result.target.bounds.y} ${result.target.bounds.width}×${result.target.bounds.height} (${result.driver})`
          : `driver: ${result.driver}`
      );
      return result;
    } catch (error) {
      diag('error', 'action', `${step.kind} "${truncate(step.label, 80)}" failed: ${errorMessage(error)}`);
      throw error;
    }
  });

  ipcMain.handle('driver:smoke', async () => {
    await focusScratch();
    const driver = await resolveDriver(currentSettings.driver);
    if (!(await driver.isAvailable())) {
      diag('warn', 'driver', 'Driver smoke test: driver is unavailable.');
      return { ok: false, detail: 'Driver is unavailable.', driver: 'fixture' };
    }
    const bounds = screen.getPrimaryDisplay().bounds;
    const move = await driver.run({
      type: 'move',
      x: bounds.x + Math.round(bounds.width / 2),
      y: bounds.y + Math.round(bounds.height / 2)
    });
    if (!move.ok) {
      diag('error', 'driver', `Driver smoke test failed: ${move.detail}`);
      return move;
    }
    const typed = await driver.run({ type: 'type', text: 'Lumen driver test' });
    diag(typed.ok ? 'info' : 'error', 'driver', `Driver smoke test (${driver.name}): ${typed.detail}`);
    return typed;
  });

  ipcMain.handle('provider:gemini', async (_event, input: unknown) => {
    const record = (input ?? {}) as {
      prompt?: unknown;
      observation?: unknown;
      replan?: unknown;
    };
    const prompt = typeof record.prompt === 'string' ? record.prompt : '';
    const observation: DesktopObservation = desktopObservationSchema.parse(record.observation);
    const replan =
      record.replan === null || record.replan === undefined
        ? undefined
        : (replanContextSchema.parse(record.replan) as ReplanContext);
    const apiKey = currentSettings.geminiApiKey || process.env.GEMINI_API_KEY || '';
    diag('info', 'planner', 'Gemini plan requested', `${observation.targets.length} targets`);
    try {
      const plan = await requestGeminiPlan({ apiKey, prompt, observation, replan });
      diag('info', 'planner', `Gemini plan received: ${plan.title}`, `${plan.steps.length} steps`);
      return plan;
    } catch (error) {
      diag('error', 'planner', `Gemini plan failed: ${errorMessage(error)}`);
      throw error;
    }
  });

  ipcMain.handle('provider:opencode', async (_event, input: unknown) => {
    const record = (input ?? {}) as {
      prompt?: unknown;
      observation?: unknown;
      replan?: unknown;
    };
    const prompt = typeof record.prompt === 'string' ? record.prompt : '';
    const observation: DesktopObservation = desktopObservationSchema.parse(record.observation);
    const replan =
      record.replan === null || record.replan === undefined
        ? undefined
        : (replanContextSchema.parse(record.replan) as ReplanContext);
    const apiKey = currentSettings.opencodeApiKey || process.env.OPENCODE_API_KEY || '';
    const model = currentSettings.opencodeModel;
    diag('info', 'planner', 'OpenCode plan requested', `${observation.targets.length} targets`);
    try {
      const plan = await requestOpenCodePlan({ apiKey, prompt, observation, replan, model });
      diag('info', 'planner', `OpenCode plan received: ${plan.title}`, `${plan.steps.length} steps`);
      return plan;
    } catch (error) {
      diag('error', 'planner', `OpenCode plan failed: ${errorMessage(error)}`);
      throw error;
    }
  });

  ipcMain.handle('opencode:models', async (_event, input: unknown) => {
    const record = (input ?? {}) as { apiKey?: unknown };
    const supplied = typeof record.apiKey === 'string' ? record.apiKey.trim() : '';
    const apiKey =
      supplied || currentSettings.opencodeApiKey || process.env.OPENCODE_API_KEY || '';
    diag('info', 'planner', 'OpenCode model list requested');
    try {
      const models = await listOpenCodeModels({ apiKey });
      diag('info', 'planner', `OpenCode model list received: ${models.length} models`);
      return models;
    } catch (error) {
      diag('error', 'planner', `OpenCode model list failed: ${errorMessage(error)}`);
      throw error;
    }
  });

  ipcMain.handle('provider:custom', async (_event, input: unknown) => {
    const record = (input ?? {}) as {
      profile?: unknown;
      prompt?: unknown;
      observation?: unknown;
      replan?: unknown;
    };
    const profile = customProviderProfileSchema.parse(record.profile);
    const prompt = typeof record.prompt === 'string' ? record.prompt : '';
    const observation: DesktopObservation = desktopObservationSchema.parse(record.observation);
    const replan =
      record.replan === null || record.replan === undefined
        ? undefined
        : (replanContextSchema.parse(record.replan) as ReplanContext);
    diag('info', 'planner', `Custom provider plan requested: ${profile.name}`, `${observation.targets.length} targets`);
    try {
      const plan = await requestCustomProviderPlan({ profile, prompt, observation, replan });
      diag('info', 'planner', `Custom provider plan received: ${plan.title}`, `${plan.steps.length} steps`);
      return plan;
    } catch (error) {
      diag('error', 'planner', `Custom provider plan failed: ${errorMessage(error)}`);
      throw error;
    }
  });

  ipcMain.handle('custom:test', async (_event, input: unknown) => {
    const record = (input ?? {}) as { profile?: unknown };
    const profile = customProviderConnectionSchema.parse(record.profile);
    diag('info', 'planner', 'Custom provider connection test requested');
    const result = await testCustomProvider({ profile });
    diag(result.ok ? 'info' : 'warn', 'planner', `Custom provider connection test: ${result.message}`);
    return result;
  });

  ipcMain.handle('logs:list', async (_event, input: unknown) => {
    const limit = typeof input === 'number' && Number.isFinite(input) ? Math.floor(input) : 500;
    return diagnostics?.list(limit) ?? [];
  });

  ipcMain.handle('logs:clear', async () => {
    if (!diagnostics) return;
    await diagnostics.clear();
    diagnostics.log('info', 'logs', 'Logs cleared by user.');
  });

  ipcMain.handle('logs:export', async () => (diagnostics ? diagnostics.exportText() : ''));

  ipcMain.handle('logs:copy', async () => {
    if (!diagnostics) return false;
    const text = await diagnostics.exportText();
    clipboard.writeText(text);
    diagnostics.log('info', 'logs', 'Logs copied to clipboard.', `${text.length} characters`);
    return true;
  });

  ipcMain.handle('logs:reveal', async () => {
    if (!diagnostics) return { ok: false, detail: 'Log system is not ready.' };
    await diagnostics.ensureFile();
    const info = diagnostics.info();
    if (existsSync(info.file)) {
      shell.showItemInFolder(info.file);
      return { ok: true, detail: `Opened ${info.file}` };
    }
    const openError = await shell.openPath(info.directory);
    return openError
      ? { ok: false, detail: openError }
      : { ok: true, detail: `Opened ${info.directory}` };
  });

  ipcMain.handle('logs:info', async () => {
    return diagnostics?.info() ?? { directory: '', file: '', entryCount: 0 };
  });

  ipcMain.handle('logs:write', async (_event, input: unknown) => {
    if (!diagnostics) return;
    const record = (input ?? {}) as { level?: unknown; category?: unknown; message?: unknown };
    const level: DiagnosticLevel =
      record.level === 'debug' ||
      record.level === 'info' ||
      record.level === 'warn' ||
      record.level === 'error'
        ? record.level
        : 'info';
    const category =
      typeof record.category === 'string' && record.category.trim()
        ? record.category.trim().slice(0, 60)
        : 'renderer';
    const message = typeof record.message === 'string' ? record.message.slice(0, 4000) : '';
    if (message) diagnostics.log(level, category, message);
  });

  ipcMain.handle('tests:run', async (_event, input: unknown) => {
    const record = (input ?? {}) as { testId?: unknown; planner?: unknown };
    const testId =
      typeof record.testId === 'string' && isRealTestId(record.testId) ? record.testId : null;
    if (!testId) {
      return {
        testId: 'planner' as const,
        status: 'failed' as const,
        message: `Unknown real-world test: ${String(record.testId)}`,
        durationMs: 0,
        details: []
      };
    }
    const plannerRecord = (record.planner ?? {}) as { provider?: unknown; profileId?: unknown };
    const provider = plannerRecord.provider;
    const planner: RealTestPlannerSelection = {
      provider:
        provider === 'gemini' ||
        provider === 'opencode' ||
        provider === 'custom' ||
        provider === 'scripted'
          ? provider
          : 'scripted',
      profileId:
        typeof plannerRecord.profileId === 'string' && plannerRecord.profileId.trim()
          ? plannerRecord.profileId.trim()
          : undefined
    };
    if (realTestRunning) {
      return {
        testId,
        status: 'failed' as const,
        message: 'A real-world test is already running.',
        durationMs: 0,
        details: []
      };
    }
    realTestRunning = true;
    syntheticTargets = [];
    invalidateObservationCache();
    try {
      const context: RealTestContext = {
        log: (level, category, message, data) => diag(level, category, message, data),
        ensureCapture: ensureCaptureStarted,
        observe: () => observeForApp({ profile: 'full' }),
        plan: (plannerSelection, prompt, observation) =>
          planForRealTest(plannerSelection, prompt, observation),
        executeStep: (step) => actionExecutor.execute(step),
        driverName: async () => (await resolveDriver(currentSettings.driver)).name,
        showView: async (view) => {
          await dispatchView(view);
          await delay(150);
        },
        focusApp: async () => {
          await revealMainWindow();
          await delay(120);
        },
        prepareTestsPage,
        clearScratch: clearScratchField,
        readScratch: readScratchField,
        readClickTarget: (accurate) => readClickTargetState(accurate === true),
        setSyntheticTargets: (targets) => {
          syntheticTargets = targets;
          invalidateObservationCache();
        },
        launchDialog,
        sleep: delay,
        now: () => Date.now()
      };
      return (await runRealTest(testId, planner, context)) as RealTestResult;
    } finally {
      realTestRunning = false;
      syntheticTargets = [];
      invalidateObservationCache();
    }
  });

  ipcMain.handle('update:status', async () => {
    if (!updateManager) throw new Error('Update manager is not ready.');
    return updateManager.getState();
  });

  ipcMain.handle('update:check', async () => {
    if (!updateManager) throw new Error('Update manager is not ready.');
    return updateManager.checkForUpdates();
  });

  ipcMain.handle('update:install', async () => {
    if (!updateManager) throw new Error('Update manager is not ready.');
    return updateManager.installAvailable(false);
  });

  ipcMain.handle('update:restart', async () => {
    if (!updateManager) return { ok: false, detail: 'Update manager is not ready.' };
    return updateManager.restartApp();
  });

  ipcMain.handle('update:rollback', async () => {
    if (!updateManager) throw new Error('Update manager is not ready.');
    return updateManager.manualRollback();
  });

  ipcMain.handle('session:activity', async (_event, input: unknown) => {
    updateManager?.setSessionActive(input === true);
  });

  ipcMain.handle('voice:start', async () => {
    disposeVoice();
    const apiKey = currentSettings.geminiApiKey || process.env.GEMINI_API_KEY || '';
    const voice = new VoiceSession({
      apiKey,
      baseUrl: process.env.LUMEN_VOICE_WS_URL?.trim() || GEMINI_LIVE_WS_BASE,
      onEvent: (event) => {
        if (event.type === 'status' && event.state === 'closed') voiceSession = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('voice:event', event);
        }
      }
    });
    voiceSession = voice;
    const result = await voice.start();
    if (!result.ok) {
      if (voiceSession === voice) voiceSession = null;
      voice.stop();
    }
    return result;
  });

  ipcMain.handle('voice:stop', async () => {
    disposeVoice();
  });

  ipcMain.on('voice:audio', (_event, input: unknown) => {
    if (typeof input === 'string') voiceSession?.sendAudio(input);
  });

  ipcMain.on('voice:audio-end', () => {
    voiceSession?.endAudio();
  });

  ipcMain.on('renderer:ready', () => {
    updateManager?.markRendererReady();
  });
}

function mediaPermissionAllowed(webContents: Electron.WebContents | null): boolean {
  if (!webContents) return true;
  if (mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents) {
    return true;
  }
  try {
    const url = webContents.getURL();
    return url.includes('capture.html') || url.includes('captureWorker');
  } catch {
    return false;
  }
}

void app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  diagnostics = new DiagnosticLog({ directory: path.join(app.getPath('userData'), 'logs') });
  diagnostics.subscribe((entry) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('logs:entry', entry);
    }
  });
  diag(
    'info',
    'app',
    `Lumen ${app.getVersion()} starting`,
    `platform=${process.platform} session=${detectPlatformSession()}`
  );
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedPermission = permission === 'media' || permission === 'display-capture';
    callback(allowedPermission && mediaPermissionAllowed(webContents));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    if (permission !== 'media' && permission !== 'display-capture') return false;
    return webContents === null || mediaPermissionAllowed(webContents);
  });
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const display = screen.getPrimaryDisplay();
        const sources = await withTimeout(
          desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 0, height: 0 }
          }),
          6000,
          []
        );
        const source =
          sources.find((entry) => entry.display_id === String(display.id)) ?? sources[0];
        if (source) {
          callback({ video: source });
        } else {
          callback(null);
        }
      } catch {
        callback(null);
      }
    },
    { useSystemPicker: true }
  );
  settingsStore = new SettingsStore();
  currentSettings = applyEnvOverrides(await settingsStore.load());
  if (diagnostics) diagnostics.setSecrets(collectSecrets(currentSettings));
  diag(
    'info',
    'settings',
    `Settings loaded. Provider: ${currentSettings.provider}; mode: ${currentSettings.mode}; driver: ${currentSettings.driver}.`
  );
  updateManager = new UpdateManager({
    currentVersion: app.getVersion(),
    userDataDir: app.getPath('userData'),
    feedBaseUrl: process.env.LUMEN_UPDATE_FEED_BASE?.trim() || DEFAULT_UPDATE_FEED_BASE,
    targetPath: updateTargetPath(),
    arch: process.arch,
    fetchImpl: fetch,
    relaunch: relaunchForUpdate,
    pinnedPublicKeyPem: process.env.LUMEN_UPDATE_PINNED_PUBLIC_KEY,
    channel: currentSettings.updateChannel,
    autoUpdate: currentSettings.autoUpdate,
    onState: (state) => {
      const stateKey = `${state.phase}|${state.message ?? ''}`;
      if (stateKey !== lastLoggedUpdateState) {
        lastLoggedUpdateState = stateKey;
        const level: DiagnosticLevel =
          state.phase === 'error'
            ? 'error'
            : state.phase === 'rolled-back' || state.phase === 'blocked'
              ? 'warn'
              : 'info';
        diag(
          level,
          'updates',
          `Update ${state.phase}${state.message ? `: ${state.message}` : ''}`,
          state.availableVersion ? `available=${state.availableVersion}` : undefined
        );
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:state', state);
      }
    }
  });
  const updateInit = await updateManager.initialize();
  if (updateInit.relaunching && process.env.LUMEN_UPDATE_NO_RELAUNCH !== '1') {
    return;
  }
  mainWindow = createMainWindow();
  capture = new LiveCaptureService({
    preloadPath: preloadPath(),
    onPreview: (frame) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('capture:frame', frame);
      }
    },
    onState: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('perception:state', state);
      }
    },
    getExcludeRects: () => {
      if (detectPlatformSession() === 'wayland') {
        return ownWindowBoundsCache ? [ownWindowBoundsCache] : [];
      }
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return [];
      try {
        return [mainWindow.getBounds()];
      } catch {
        return [];
      }
    },
    onLog: (level, message) => diag(level, 'capture', message)
  });
  overlay = new OverlayController(preloadPath());
  registerIpc();

  registerShortcuts(sendSessionCommand);

  if (process.env.LUMEN_UPDATE_DISABLED !== '1') {
    const delayMs = Math.max(200, Number(process.env.LUMEN_UPDATE_AUTO_DELAY_MS ?? 2500) || 2500);
    autoUpdateTimer = setTimeout(() => {
      autoUpdateTimer = null;
      const task = currentSettings.autoUpdate
        ? updateManager?.runAutoUpdate()
        : updateManager?.checkForUpdates();
      void task?.catch(() => undefined);
    }, delayMs);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  diag('info', 'app', 'Lumen shutting down.');
  void diagnostics?.flush();
  if (autoUpdateTimer) {
    clearTimeout(autoUpdateTimer);
    autoUpdateTimer = null;
  }
  updateManager?.dispose();
  disposeVoice();
  capture?.dispose();
  capture = null;
  overlay?.dispose();
  unregisterShortcuts();
  closeAccessibility();
});
