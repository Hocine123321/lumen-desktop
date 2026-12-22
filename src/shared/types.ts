export type ProviderId = 'scripted' | 'gemini';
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

export type StepKind = 'highlight' | 'type' | 'send' | 'wait';
export type RiskLevel = 'low' | 'medium' | 'high';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlanStep {
  id: string;
  kind: StepKind;
  label: string;
  target?: string;
  text?: string;
  requiresApproval?: boolean;
  risk?: RiskLevel;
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

export interface Settings {
  provider: ProviderId;
  mode: SessionMode;
  driver: 'auto' | 'xdotool' | 'fixture';
  overlayEnabled: boolean;
  budgetMinutes: number;
  geminiApiKey: string;
}

export interface OverlayState {
  visible: boolean;
  rect?: Rect;
  label?: string;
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

export interface LumenApi {
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<Settings>;
  captureStart(): Promise<{ ok: boolean; detail: string }>;
  captureStop(): Promise<{ ok: boolean }>;
  onCaptureFrame(callback: (frame: CaptureFrame) => void): () => void;
  overlayUpdate(state: OverlayState): Promise<void>;
  driverRun(action: DriverAction): Promise<DriverResult>;
  driverSmoke(): Promise<DriverResult>;
  planWithGemini(prompt: string): Promise<Plan>;
  onSessionCommand(callback: (command: 'toggle' | 'stop') => void): () => void;
  onFocusScratch(callback: () => void): () => void;
}
