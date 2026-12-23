export type ProviderId = 'scripted' | 'gemini' | 'opencode' | 'custom';
export type CustomProviderFormat = 'openai' | 'gemini';
export type SessionMode = 'read-only' | 'dry-run' | 'drive';
export type SessionStatus =
  | 'idle'
  | 'listening'
  | 'planning'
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
  kind: 'targetText' | 'screenText' | 'windowTitle' | 'changed';
  text?: string;
  target?: SemanticTarget;
  timeoutMs?: number;
}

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

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  channel: UpdateChannel;
  availableVersion?: string;
  releaseTag?: string;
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
  driver: 'auto' | 'xdotool' | 'fixture';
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
  bounds: Rect;
  source: 'accessibility' | 'ocr';
  confidence: number;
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
  driver: 'xdotool' | 'fixture';
  target?: ResolvedTarget;
  source?: 'accessibility' | 'ocr';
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
  driver: 'xdotool' | 'fixture';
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

export interface LumenApi {
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<Settings>;
  captureStart(): Promise<{ ok: boolean; detail: string }>;
  captureStop(): Promise<{ ok: boolean }>;
  onCaptureFrame(callback: (frame: CaptureFrame) => void): () => void;
  overlayUpdate(state: OverlayState): Promise<void>;
  observe(): Promise<DesktopObservation>;
  resolveTarget(target: SemanticTarget): Promise<ResolvedTarget | null>;
  executeAction(step: PlanStep): Promise<ActionResult>;
  driverSmoke(): Promise<DriverResult>;
  voiceStart(): Promise<VoiceStartResult>;
  voiceStop(): Promise<void>;
  voiceAudio(data: string): void;
  voiceAudioEnd(): void;
  onVoiceEvent(callback: (event: VoiceEvent) => void): () => void;
  planWithGemini(prompt: string, observation: DesktopObservation): Promise<Plan>;
  planWithOpenCode(prompt: string, observation: DesktopObservation): Promise<Plan>;
  listOpenCodeModels(apiKey: string): Promise<OpenCodeModel[]>;
  planWithCustomProvider(
    profile: CustomProviderProfile,
    prompt: string,
    observation: DesktopObservation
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
