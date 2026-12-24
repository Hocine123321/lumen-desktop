import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  Menu,
  screen,
  session
} from 'electron';
import { spawn } from 'node:child_process';
import path from 'node:path';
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
  LivePerceptionState,
  Rect,
  ReplanContext,
  SemanticTarget,
  Settings
} from '../shared/types';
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

const nativeWayland =
  process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY);
if (process.platform === 'linux') {
  if (nativeWayland && process.env.LUMEN_FORCE_X11 !== '1') {
    app.commandLine.appendSwitch('ozone-platform', 'wayland');
  } else {
    app.commandLine.appendSwitch('ozone-platform', 'x11');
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
let voiceSession: VoiceSession | null = null;
let autoUpdateTimer: NodeJS.Timeout | null = null;
let currentSettings: Settings = defaultSettings();
let ownWindowBoundsCache: Rect | null = null;
let lastExternalWindow: DesktopWindow | null = null;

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

async function resolveDriver(requested: Settings['driver']): Promise<ComputerDriver> {
  const forceFixture = process.env.LUMEN_DRIVER === 'fixture';
  if (forceFixture) return fixtureDriver;
  if (requested === 'fixture') return fixtureDriver;
  const platform = detectPlatformSession();
  const wantYdotool = requested === 'ydotool' || (requested === 'auto' && platform === 'wayland');
  if (wantYdotool && (await ydotoolDriver.isAvailable())) return ydotoolDriver;
  const wantXdotool = requested === 'xdotool' || requested === 'auto';
  if (wantXdotool && (await xdotoolDriver.isAvailable())) return xdotoolDriver;
  return fixtureDriver;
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

async function observeForApp(options: {
  profile?: 'full' | 'fast';
  targetHint?: SemanticTarget | null;
} = {}): Promise<DesktopObservation> {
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
        await delay(220);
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
      freshAfter: temporarilyHidden ? hiddenAt : undefined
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
  capture: () => captureAccess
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
    backgroundColor: '#0b0d12',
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
  await delay(250);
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

function registerIpc(): void {
  ipcMain.handle('app:get-settings', async () => {
    currentSettings = applyEnvOverrides((await settingsStore?.load()) ?? currentSettings);
    return currentSettings;
  });

  ipcMain.handle('settings:save', async (_event, input: unknown) => {
    const parsed = settingsSchema.parse(input) as Settings;
    currentSettings = applyEnvOverrides((await settingsStore?.save(parsed)) ?? parsed);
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
    return focusWindowForApp({
      app: target.app,
      window: target.window ?? (target.role === 'window' ? target.label : undefined),
      title: target.role === 'window' ? target.label : undefined
    });
  });

  ipcMain.handle('desktop:observe', async () => observeForApp());

  ipcMain.handle('target:resolve', async (_event, input: unknown) => {
    if (input === null || input === undefined) return null;
    const target = semanticTargetSchema.parse(input);
    return actionExecutor.resolveTarget(target);
  });

  ipcMain.handle('action:execute', async (_event, input: unknown) => {
    const step = planStepSchema.parse(input);
    return actionExecutor.execute(step);
  });

  ipcMain.handle('driver:smoke', async () => {
    await focusScratch();
    const driver = await resolveDriver(currentSettings.driver);
    if (!(await driver.isAvailable())) {
      return { ok: false, detail: 'Driver is unavailable.', driver: 'fixture' };
    }
    const bounds = screen.getPrimaryDisplay().bounds;
    const move = await driver.run({
      type: 'move',
      x: bounds.x + Math.round(bounds.width / 2),
      y: bounds.y + Math.round(bounds.height / 2)
    });
    if (!move.ok) return move;
    return driver.run({ type: 'type', text: 'Lumen driver test' });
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
    return requestGeminiPlan({ apiKey, prompt, observation, replan });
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
    return requestOpenCodePlan({ apiKey, prompt, observation, replan, model });
  });

  ipcMain.handle('opencode:models', async (_event, input: unknown) => {
    const record = (input ?? {}) as { apiKey?: unknown };
    const supplied = typeof record.apiKey === 'string' ? record.apiKey.trim() : '';
    const apiKey =
      supplied || currentSettings.opencodeApiKey || process.env.OPENCODE_API_KEY || '';
    return listOpenCodeModels({ apiKey });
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
    return requestCustomProviderPlan({ profile, prompt, observation, replan });
  });

  ipcMain.handle('custom:test', async (_event, input: unknown) => {
    const record = (input ?? {}) as { profile?: unknown };
    const profile = customProviderConnectionSchema.parse(record.profile);
    return testCustomProvider({ profile });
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
    }
  });
  overlay = new OverlayController(preloadPath());
  registerIpc();

  registerShortcuts(sendSessionCommand);

  if (process.env.LUMEN_UPDATE_DISABLED !== '1' && currentSettings.autoUpdate) {
    const delayMs = Math.max(200, Number(process.env.LUMEN_UPDATE_AUTO_DELAY_MS ?? 2500) || 2500);
    autoUpdateTimer = setTimeout(() => {
      autoUpdateTimer = null;
      void updateManager?.runAutoUpdate().catch(() => undefined);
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
