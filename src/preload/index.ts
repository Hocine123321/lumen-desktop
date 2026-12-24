import { contextBridge, ipcRenderer } from 'electron';
import type {
  ActionResult,
  CaptureFrame,
  CustomProviderTestResult,
  DesktopObservation,
  DiagnosticEntry,
  DiagnosticInfo,
  DiagnosticLevel,
  DriverResult,
  LumenApi,
  OpenCodeModel,
  OverlayState,
  Plan,
  PlanStep,
  RealTestId,
  RealTestPlannerSelection,
  RealTestResult,
  ResolvedTarget,
  SemanticTarget,
  Settings,
  UpdateState,
  VoiceEvent,
  VoiceStartResult,
  CaptureWorkerConfig,
  CaptureWorkerMeta,
  CaptureWorkerSnapshot,
  LivePerceptionState,
  ReplanContext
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
  perceptionState: () => ipcRenderer.invoke('perception:state') as Promise<LivePerceptionState>,
  onPerceptionState: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: LivePerceptionState) =>
      callback(state);
    ipcRenderer.on('perception:state', listener);
    return () => ipcRenderer.removeListener('perception:state', listener);
  },
  cancelAction: () => ipcRenderer.invoke('action:cancel') as Promise<void>,
  captureWorkerOnStart: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, config: CaptureWorkerConfig) =>
      callback(config);
    ipcRenderer.on('capture-worker:start', listener);
    return () => ipcRenderer.removeListener('capture-worker:start', listener);
  },
  captureWorkerOnStop: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('capture-worker:stop', listener);
    return () => ipcRenderer.removeListener('capture-worker:stop', listener);
  },
  captureWorkerOnSnapshotRequest: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('capture-worker:snapshot-request', listener);
    return () => ipcRenderer.removeListener('capture-worker:snapshot-request', listener);
  },
  captureWorkerMeta: (meta: CaptureWorkerMeta) => {
    ipcRenderer.send('capture:worker-meta', meta);
  },
  captureWorkerSnapshot: (frame: CaptureWorkerSnapshot) => {
    ipcRenderer.send('capture:worker-snapshot', frame);
  },
  captureWorkerError: (message: string) => {
    ipcRenderer.send('capture:worker-error', message);
  },
  captureWorkerState: (state: 'ready' | 'stopped') => {
    ipcRenderer.send('capture:worker-state', state);
  },
  overlayUpdate: (state: OverlayState) =>
    ipcRenderer.invoke('overlay:update', state) as Promise<void>,
  showWindow: () => ipcRenderer.invoke('window:show') as Promise<void>,
  focusTargetWindow: (target) =>
    ipcRenderer.invoke('window:focus', target) as Promise<{ ok: boolean; detail: string }>,
  logsList: (limit?: number) =>
    ipcRenderer.invoke('logs:list', limit) as Promise<DiagnosticEntry[]>,
  logsClear: () => ipcRenderer.invoke('logs:clear') as Promise<void>,
  logsExport: () => ipcRenderer.invoke('logs:export') as Promise<string>,
  logsCopy: () => ipcRenderer.invoke('logs:copy') as Promise<boolean>,
  logsReveal: () =>
    ipcRenderer.invoke('logs:reveal') as Promise<{ ok: boolean; detail: string }>,
  logsInfo: () => ipcRenderer.invoke('logs:info') as Promise<DiagnosticInfo>,
  logFromRenderer: (level: DiagnosticLevel, category: string, message: string) =>
    ipcRenderer.invoke('logs:write', { level, category, message }) as Promise<void>,
  onLogEntry: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, entry: DiagnosticEntry) =>
      callback(entry);
    ipcRenderer.on('logs:entry', listener);
    return () => ipcRenderer.removeListener('logs:entry', listener);
  },
  runRealTest: (request: {
    testId: RealTestId;
    planner: RealTestPlannerSelection;
  }) => ipcRenderer.invoke('tests:run', request) as Promise<RealTestResult>,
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
  planWithGemini: (prompt: string, observation: DesktopObservation, replan?: ReplanContext) => {
    const payload: Record<string, unknown> = { prompt, observation };
    if (replan) payload.replan = replan;
    return ipcRenderer.invoke('provider:gemini', payload) as Promise<Plan>;
  },
  planWithOpenCode: (prompt: string, observation: DesktopObservation, replan?: ReplanContext) => {
    const payload: Record<string, unknown> = { prompt, observation };
    if (replan) payload.replan = replan;
    return ipcRenderer.invoke('provider:opencode', payload) as Promise<Plan>;
  },
  listOpenCodeModels: (apiKey: string) =>
    ipcRenderer.invoke('opencode:models', { apiKey }) as Promise<OpenCodeModel[]>,
  planWithCustomProvider: (
    profile,
    prompt: string,
    observation: DesktopObservation,
    replan?: ReplanContext
  ) => {
    const payload: Record<string, unknown> = { profile, prompt, observation };
    if (replan) payload.replan = replan;
    return ipcRenderer.invoke('provider:custom', payload) as Promise<Plan>;
  },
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
