import { app, BrowserWindow, ipcMain, Menu, screen } from 'electron';
import path from 'node:path';
import { CaptureService } from './capture';
import { OverlayController } from './overlay';
import { SettingsStore, defaultSettings } from './settings';
import { registerShortcuts, unregisterShortcuts } from './shortcuts';
import { XdotoolDriver } from './driver/xdotool';
import { FixtureDriver } from './driver/fixture';
import type { ComputerDriver } from './driver/types';
import { driverActionSchema, overlayStateSchema, settingsSchema } from '../shared/schemas';
import type { DriverAction, Settings } from '../shared/types';
import { requestGeminiPlan } from '../shared/geminiProvider';

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
  app.commandLine.appendSwitch('enable-transparent-visuals');
}
if (process.env.LUMEN_E2E === '1') {
  app.disableHardwareAcceleration();
}
app.setName('Lumen');

let mainWindow: BrowserWindow | null = null;
let overlay: OverlayController | null = null;
let capture: CaptureService | null = null;
let settingsStore: SettingsStore | null = null;
let currentSettings: Settings = defaultSettings();

const xdotoolDriver = new XdotoolDriver();
const fixtureDriver = new FixtureDriver();

function preloadPath(): string {
  return path.join(__dirname, '../preload/index.js');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveDriver(requested: Settings['driver']): Promise<ComputerDriver> {
  const forceFixture = process.env.LUMEN_E2E === '1' || process.env.LUMEN_DRIVER === 'fixture';
  const wantXdotool =
    !forceFixture && (requested === 'xdotool' || (requested === 'auto' && process.env.LUMEN_DRIVER !== 'fixture'));
  if (wantXdotool && (await xdotoolDriver.isAvailable())) return xdotoolDriver;
  return fixtureDriver;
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
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    capture?.stop();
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
  mainWindow.focus();
  mainWindow.webContents.focus();
  mainWindow.webContents.send('focus-scratch');
  await delay(250);
}

function registerIpc(): void {
  ipcMain.handle('app:get-settings', async () => {
    currentSettings = (await settingsStore?.load()) ?? currentSettings;
    return currentSettings;
  });

  ipcMain.handle('settings:save', async (_event, input: unknown) => {
    const parsed = settingsSchema.parse(input) as Settings;
    currentSettings = (await settingsStore?.save(parsed)) ?? parsed;
    return currentSettings;
  });

  ipcMain.handle('capture:start', async () => {
    if (!capture) return { ok: false, detail: 'Capture service is not ready.' };
    const requested =
      process.env.LUMEN_E2E === '1' || process.env.LUMEN_CAPTURE === 'fixture' ? 'fixture' : 'auto';
    return capture.start(requested);
  });

  ipcMain.handle('capture:stop', async () => {
    capture?.stop();
    return { ok: true };
  });

  ipcMain.handle('overlay:update', async (_event, input: unknown) => {
    const state = overlayStateSchema.parse(input);
    await overlay?.update(state);
  });

  ipcMain.handle('driver:run', async (_event, input: unknown) => {
    const action = driverActionSchema.parse(input) as DriverAction;
    if (action.type === 'type' && action.focusScratch) {
      await focusScratch();
    }
    const driver = await resolveDriver(currentSettings.driver);
    return driver.run(action);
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
    const prompt = typeof (input as { prompt?: unknown })?.prompt === 'string' ? (input as { prompt: string }).prompt : '';
    const apiKey = currentSettings.geminiApiKey || process.env.GEMINI_API_KEY || '';
    return requestGeminiPlan({ apiKey, prompt });
  });
}

void app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  settingsStore = new SettingsStore();
  currentSettings = await settingsStore.load();
  mainWindow = createMainWindow();
  capture = new CaptureService((frame) => {
    mainWindow?.webContents.send('capture:frame', frame);
  });
  overlay = new OverlayController(preloadPath());
  registerIpc();

  registerShortcuts(sendSessionCommand);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  capture?.stop();
  overlay?.dispose();
  unregisterShortcuts();
});
