import { contextBridge, ipcRenderer } from 'electron';
import type {
  CaptureFrame,
  DriverAction,
  DriverResult,
  LumenApi,
  OverlayState,
  Plan,
  Settings
} from '../shared/types';

const api: LumenApi = {
  getSettings: () => ipcRenderer.invoke('app:get-settings') as Promise<Settings>,
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings) as Promise<Settings>,
  captureStart: () =>
    ipcRenderer.invoke('capture:start') as Promise<{ ok: boolean; detail: string }>,
  captureStop: () => ipcRenderer.invoke('capture:stop') as Promise<{ ok: boolean }>,
  onCaptureFrame: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, frame: CaptureFrame) => callback(frame);
    ipcRenderer.on('capture:frame', listener);
    return () => ipcRenderer.removeListener('capture:frame', listener);
  },
  overlayUpdate: (state: OverlayState) =>
    ipcRenderer.invoke('overlay:update', state) as Promise<void>,
  driverRun: (action: DriverAction) =>
    ipcRenderer.invoke('driver:run', action) as Promise<DriverResult>,
  driverSmoke: () => ipcRenderer.invoke('driver:smoke') as Promise<DriverResult>,
  planWithGemini: (prompt) => ipcRenderer.invoke('provider:gemini', { prompt }) as Promise<Plan>,
  onSessionCommand: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, command: 'toggle' | 'stop') =>
      callback(command);
    ipcRenderer.on('session:command', listener);
    return () => ipcRenderer.removeListener('session:command', listener);
  },
  onFocusScratch: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('focus-scratch', listener);
    return () => ipcRenderer.removeListener('focus-scratch', listener);
  }
};

contextBridge.exposeInMainWorld('lumen', api);
