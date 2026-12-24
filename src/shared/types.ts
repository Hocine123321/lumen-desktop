export type ProviderId = 'scripted' | 'gemini' | 'opencode' | 'custom';
export type CustomProviderFormat = 'openai' | 'gemini';
export type SessionMode = 'read-only' | 'dry-run' | 'drive';
export type SessionStatus =
  | 'idle'
  | 'listening'
  | 'planning'
  | 'replanning'
  | 'awaiting_approval'
  | 'executing'
  | 'verifying'
  | 'done'
  | 'stopped'
  | 'error';

export type SemanticRole =
  | 'button'
  | 'textField'
  | 'link'
  | 'menuItem'
  | 'tab'
  | 'checkbox'
  | 'radio'
  | 'listItem'
  | 'comboBox'
  | 'scrollBar'
  | 'text'
  | 'window'
  | 'other';

export type StepKind =
  | 'highlight'
  | 'focus'
  | 'click'
  | 'type'
  | 'key'
  | 'scroll'
  | 'send'
  | 'delete'
  | 'wait';

export type RiskLevel = 'low' | 'medium' | 'high';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SemanticTarget {
  role?: SemanticRole;
  label?: string;
  app?: string;
  window?: string;
  text?: string;
  exact?: boolean;
  index?: number;
}

export interface VerificationSpec {
  kind: 'targetText' | 'screenText' | 'windowTitle' | 'changed' | 'targetState';
  text?: string;
  target?: SemanticTarget;
  timeoutMs?: number;
  state?: TargetState;
}

export type TargetState =
  | 'present'
  | 'absent'
  | 'enabled'
  | 'disabled'
  | 'focused'
  | 'checked'
  | 'unchecked';

export interface PlanStep {
  id: string;
  kind: StepKind;
  label: string;
  target?: SemanticTarget;
  text?: string;
  key?: string;
  amount?: number;
  requiresApproval?: boolean;
  risk?: RiskLevel;
  verification?: VerificationSpec;
}

export interface Plan {
  id: string;
  title: string;
  summary: string;
  steps: PlanStep[];
  warnings: string[];
}

export interface LogEntry {
  id: string;
  time: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface SessionState {
  status: SessionStatus;
  mode: SessionMode;
  plan: Plan | null;
  stepIndex: number;
  approved: boolean;
  error: string | null;
}

export type SessionEvent =
  | { type: 'SET_MODE'; mode: SessionMode }
  | { type: 'START_LISTENING' }
  | { type: 'START_PLANNING' }
  | { type: 'START_REPLAN' }
  | { type: 'REPLAN_RECEIVED'; plan: Plan }
  | { type: 'PLAN_RECEIVED'; plan: Plan }
  | { type: 'APPROVE' }
  | { type: 'DENY' }
  | { type: 'STEP_COMPLETE' }
  | { type: 'VERIFY_COMPLETE' }
  | { type: 'STOP' }
  | { type: 'RESET' }
  | { type: 'ERROR'; message: string };

export interface CaptureFrame {
  sourceName: string;
  dataUrl: string;
  width: number;
  height: number;
  timestamp: number;
  mode: 'screen' | 'fixture';
}

export type LiveCaptureBackend = 'fixture' | 'display-media' | 'desktop-capturer';
export type LivePerceptionStatus = 'idle' | 'starting' | 'live' | 'degraded' | 'error';

export interface LivePerceptionState {
  status: LivePerceptionStatus;
  backend: LiveCaptureBackend;
  platform: 'x11' | 'wayland' | 'fixture';
  fps: number;
  targetFps: number;
  frameAgeMs: number;
  droppedFrames: number;
  changeSequence: number;
  lastChangeAt: number | null;
  lastFrameAt: number | null;
  changeRatio: number;
  overlaySupported: boolean;
  notice?: string;
}

export interface CaptureWorkerConfig {
  fps: number;
  maxSnapshotWidth: number;
  snapshotIntervalMs: number;
  gridWidth: number;
  gridHeight: number;
}

export interface CaptureWorkerMeta {
  timestamp: number;
  width: number;
  height: number;
  changeRatio: number;
  significant: boolean;
  regions: Rect[];
  gridWidth: number;
  gridHeight: number;
  fps: number;
  targetFps: number;
  droppedFrames: number;
  frameMs: number;
}

export interface CaptureWorkerSnapshot {
  timestamp: number;
  width: number;
  height: number;
  jpegBase64: string;
}

export interface ReplanContext {
  userRequest: string;
  planTitle: string;
  completed: Array<{ label: string; detail: string }>;
  failedStep?: { label: string; detail: string };
  reason: string;
  replanCount: number;
  maxReplans: number;
  maxSteps: number;
}

export type UpdateChannel = 'stable' | 'beta';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'blocked'
  | 'downloaded'
  | 'restart-required'
  | 'restarting'
  | 'health-check'
  | 'healthy'
  | 'rolled-back'
  | 'error';

export interface UpdateArtifact {
  name: string;
  kind: 'appimage' | 'deb';
  arch: string;
  url: string;
  size: number;
  sha256: string;
  sha512: string;
  signature: string;
}

export interface UpdateManifestSignature {
  algorithm: 'ed25519';
  keyId: string;
  publicKeyPem: string;
  signature: string;
}

export interface UpdateManifest {
  schemaVersion: 1;
  channel: UpdateChannel;
  version: string;
  tag: string;
  publishedAt: string;
  rolloutPercent: number;
  rollback: boolean;
  notes: string;
  artifactPublicKeyPem: string;
  artifactKeyId: string;
  artifacts: UpdateArtifact[];
  manifestSignature: UpdateManifestSignature;
}

export type UpdateHistoryAction = 'installed' | 'downloaded' | 'healthy' | 'rolled-back';

export interface UpdateHistoryEntry {
  id: string;
  version: string;
  previousVersion?: string;
  channel: UpdateChannel;
  action: UpdateHistoryAction;
  at: string;
  reason?: string;
}

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  channel: UpdateChannel;
  availableVersion?: string;
  latestVersion?: string;
  releaseTag?: string;
  releasePublishedAt?: string;
  releaseNotes?: string;
  history: UpdateHistoryEntry[];
  message?: string;
  artifactName?: string;
  artifactPath?: string;
  installSupported?: boolean;
  requiresRestart?: boolean;
  blockedBySession?: boolean;
  canRollback?: boolean;
  rolloutBucket?: number;
  rolloutPercent?: number;
  lastCheckedAt?: string;
  lastUpdate?: {
    version: string;
    previousVersion?: string;
    installedAt: string;
    healthyAt?: string;
  };
  lastRollback?: {
    from: string;
    to: string;
    at: string;
    reason: string;
  };
  pendingHealthCheck?: boolean;
}

export interface UpdatePreferences {
  channel: UpdateChannel;
  autoUpdate: boolean;
}

export interface OpenCodeModel {
  id: string;
  name?: string;
  ownedBy?: string;
}

export interface CustomProviderConnection {
  baseUrl: string;
  apiKey: string;
  model: string;
  format: CustomProviderFormat;
  headers?: Record<string, string>;
}

export interface CustomProviderProfile extends CustomProviderConnection {
  id: string;
  name: string;
}

export interface CustomProviderTestResult {
  ok: boolean;
  message: string;
}

export interface Settings {
  provider: ProviderId;
  mode: SessionMode;
  driver: 'auto' | 'xdotool' | 'ydotool' | 'fixture';
  overlayEnabled: boolean;
  budgetMinutes: number;
  geminiApiKey: string;
  opencodeApiKey: string;
  opencodeModel: string;
  customProviders: CustomProviderProfile[];
  customProviderId: string;
  updateChannel: UpdateChannel;
  autoUpdate: boolean;
}

export interface OverlayState {
  visible: boolean;
  rect?: Rect;
  label?: string;
}

export interface ResolvedTarget {
  role: SemanticRole;
  rawRole?: string;
  label: string;
  text?: string;
  app?: string;
  window?: string;
  pid?: number | null;
  bounds: Rect;
  source: 'accessibility' | 'ocr' | 'vision';
  confidence: number;
  id?: string;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  value?: string;
}

export interface DesktopWindow {
  id: string;
  pid: number | null;
  title: string;
  app: string;
  bounds: Rect;
}

export interface DesktopObservation {
  activeWindow: DesktopWindow | null;
  targets: ResolvedTarget[];
  accessibility: 'ready' | 'unavailable' | 'empty';
  ocr: 'ready' | 'unavailable' | 'empty';
  notice?: string;
}

export interface ActionResult {
  ok: boolean;
  verified: boolean;
  detail: string;
  driver: 'xdotool' | 'ydotool' | 'fixture';
  target?: ResolvedTarget;
  source?: 'accessibility' | 'ocr' | 'vision';
  confidence?: number;
  alternatives?: string[];
}

export type DriverAction =
  | { type: 'move'; x: number; y: number }
  | { type: 'click'; x?: number; y?: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'type'; text: string; focusScratch?: boolean }
  | { type: 'key'; key: string }
  | { type: 'scroll'; amount: number };

export interface DriverResult {
  ok: boolean;
  detail: string;
  driver: 'xdotool' | 'ydotool' | 'fixture';
}

export type VoiceConnectionState = 'ready' | 'closed';

export type VoiceEvent =
  | { type: 'status'; state: VoiceConnectionState }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'input-transcript'; text: string; interim: boolean; finished: boolean }
  | { type: 'output-transcript'; text: string; finished: boolean }
  | { type: 'interrupted' }
  | { type: 'turn-complete' }
  | { type: 'voice-activity'; activity: 'start' | 'end' }
  | { type: 'error'; message: string };

export interface VoiceStartResult {
  ok: boolean;
  detail: string;
}

export type DiagnosticLevel = 'debug' | 'info' | 'warn' | 'error';

export interface DiagnosticEntry {
  id: string;
  timestamp: string;
  level: DiagnosticLevel;
  category: string;
  message: string;
  data?: string;
}

export interface DiagnosticInfo {
  directory: string;
  file: string;
  entryCount: number;
}

export type RealTestId = 'planner' | 'scratch' | 'click-target' | 'external-window';

export type RealTestStatus = 'passed' | 'failed' | 'skipped';

export interface RealTestPlannerSelection {
  provider: ProviderId;
  profileId?: string;
}

export interface RealTestResult {
  testId: RealTestId;
  status: RealTestStatus;
  message: string;
  durationMs: number;
  details: string[];
}

export interface LumenApi {
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<Settings>;
  captureStart(): Promise<{ ok: boolean; detail: string }>;
  captureStop(): Promise<{ ok: boolean }>;
  onCaptureFrame(callback: (frame: CaptureFrame) => void): () => void;
  perceptionState(): Promise<LivePerceptionState>;
  onPerceptionState(callback: (state: LivePerceptionState) => void): () => void;
  cancelAction(): Promise<void>;
  captureWorkerOnStart(callback: (config: CaptureWorkerConfig) => void): () => void;
  captureWorkerOnStop(callback: () => void): () => void;
  captureWorkerOnSnapshotRequest(callback: () => void): () => void;
  captureWorkerMeta(meta: CaptureWorkerMeta): void;
  captureWorkerSnapshot(frame: CaptureWorkerSnapshot): void;
  captureWorkerError(message: string): void;
  captureWorkerState(state: 'ready' | 'stopped'): void;
  overlayUpdate(state: OverlayState): Promise<void>;
  showWindow(): Promise<void>;
  focusTargetWindow(target: SemanticTarget): Promise<{ ok: boolean; detail: string }>;
  logsList(limit?: number): Promise<DiagnosticEntry[]>;
  logsClear(): Promise<void>;
  logsExport(): Promise<string>;
  logsCopy(): Promise<boolean>;
  logsReveal(): Promise<{ ok: boolean; detail: string }>;
  logsInfo(): Promise<DiagnosticInfo>;
  logFromRenderer(level: DiagnosticLevel, category: string, message: string): Promise<void>;
  onLogEntry(callback: (entry: DiagnosticEntry) => void): () => void;
  runRealTest(request: {
    testId: RealTestId;
    planner: RealTestPlannerSelection;
  }): Promise<RealTestResult>;
  observe(): Promise<DesktopObservation>;
  resolveTarget(target: SemanticTarget): Promise<ResolvedTarget | null>;
  executeAction(step: PlanStep): Promise<ActionResult>;
  driverSmoke(): Promise<DriverResult>;
  voiceStart(): Promise<VoiceStartResult>;
  voiceStop(): Promise<void>;
  voiceAudio(data: string): void;
  voiceAudioEnd(): void;
  onVoiceEvent(callback: (event: VoiceEvent) => void): () => void;
  planWithGemini(
    prompt: string,
    observation: DesktopObservation,
    replan?: ReplanContext
  ): Promise<Plan>;
  planWithOpenCode(
    prompt: string,
    observation: DesktopObservation,
    replan?: ReplanContext
  ): Promise<Plan>;
  listOpenCodeModels(apiKey: string): Promise<OpenCodeModel[]>;
  planWithCustomProvider(
    profile: CustomProviderProfile,
    prompt: string,
    observation: DesktopObservation,
    replan?: ReplanContext
  ): Promise<Plan>;
  testCustomProvider(profile: CustomProviderConnection): Promise<CustomProviderTestResult>;
  updateStatus(): Promise<UpdateState>;
  updateCheck(): Promise<UpdateState>;
  updateInstall(): Promise<UpdateState>;
  updateRestart(): Promise<{ ok: boolean; detail: string }>;
  updateRollback(): Promise<UpdateState>;
  sessionActivity(active: boolean): Promise<void>;
  rendererReady(): void;
  onUpdateState(callback: (state: UpdateState) => void): () => void;
  onSessionCommand(callback: (command: 'toggle' | 'stop') => void): () => void;
  onFocusScratch(callback: () => void): () => void;
}
