import { contextBridge, ipcRenderer } from 'electron';
import type {
  ActionResult,
  CaptureFrame,
  CustomProviderTestResult,
  DesktopObservation,
  DriverResult,
  LumenApi,
  OpenCodeModel,
  OverlayState,
  Plan,
  PlanStep,
  ResolvedTarget,
  SemanticTarget,
  Settings,
  UpdateState,
  VoiceEvent,
  VoiceStartResult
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
  observe: () => ipcRenderer.invoke('desktop:observe') as Promise<DesktopObservation>,
  resolveTarget: (target: SemanticTarget) =>
    ipcRenderer.invoke('target:resolve', target) as Promise<ResolvedTarget | null>,
  executeAction: (step: PlanStep) =>
    ipcRenderer.invoke('action:execute', step) as Promise<ActionResult>,
  driverSmoke: () => ipcRenderer.invoke('driver:smoke') as Promise<DriverResult>,
  voiceStart: () => ipcRenderer.invoke('voice:start') as Promise<VoiceStartResult>,
  voiceStop: () => ipcRenderer.invoke('voice:stop') as Promise<void>,
  voiceAudio: (data: string) => {
    ipcRenderer.send('voice:audio', data);
  },
  voiceAudioEnd: () => {
    ipcRenderer.send('voice:audio-end');
  },
  onVoiceEvent: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, voiceEvent: VoiceEvent) =>
      callback(voiceEvent);
    ipcRenderer.on('voice:event', listener);
    return () => ipcRenderer.removeListener('voice:event', listener);
  },
  planWithGemini: (prompt: string, observation: DesktopObservation) =>
    ipcRenderer.invoke('provider:gemini', { prompt, observation }) as Promise<Plan>,
  planWithOpenCode: (prompt: string, observation: DesktopObservation) =>
    ipcRenderer.invoke('provider:opencode', { prompt, observation }) as Promise<Plan>,
  listOpenCodeModels: (apiKey: string) =>
    ipcRenderer.invoke('opencode:models', { apiKey }) as Promise<OpenCodeModel[]>,
  planWithCustomProvider: (profile, prompt, observation) =>
    ipcRenderer.invoke('provider:custom', { profile, prompt, observation }) as Promise<Plan>,
  testCustomProvider: (profile) =>
    ipcRenderer.invoke('custom:test', { profile }) as Promise<CustomProviderTestResult>,
  updateStatus: () => ipcRenderer.invoke('update:status') as Promise<UpdateState>,
  updateCheck: () => ipcRenderer.invoke('update:check') as Promise<UpdateState>,
  updateInstall: () => ipcRenderer.invoke('update:install') as Promise<UpdateState>,
  updateRestart: () =>
    ipcRenderer.invoke('update:restart') as Promise<{ ok: boolean; detail: string }>,
  updateRollback: () => ipcRenderer.invoke('update:rollback') as Promise<UpdateState>,
  sessionActivity: (active: boolean) =>
    ipcRenderer.invoke('session:activity', active) as Promise<void>,
  rendererReady: () => {
    ipcRenderer.send('renderer:ready');
  },
  onUpdateState: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: UpdateState) => callback(state);
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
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
