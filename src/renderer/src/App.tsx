import { useEffect, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon, type IconName } from './icons';
import RealTestsPanel from './RealTestsPanel';
import {
  UpdateBanner,
  UpdateHistorySection,
  UpdatesCenter,
  WhatsNewSection
} from './UpdatesCenter';
import { appendTranscript } from './voiceAudio';
import { VoiceAudioEngine } from './voiceEngine';
import {
  modeDecision,
  modeLabel,
  requiresApproval
} from '../../shared/policy';
import {
  getScriptedPlan,
  getScriptedPlanForRequest,
  type ScenarioId
} from '../../shared/scriptedProvider';
import {
  MAX_ACTION_RETRIES,
  MAX_REPLANS,
  MAX_TOTAL_STEPS,
  boundReplanPlan,
  canReplan,
  decideAfterFailure,
  replanContextFor,
  replanStepLimit,
  scriptedReplanSteps,
  shouldRetryStep,
  type FailureKind
} from '../../shared/controlLoop';
import {
  createInitialSession,
  isBusy,
  planNeedsApproval,
  sessionReducer
} from '../../shared/stateMachine';
import {
  describeAction,
  describeTarget,
  describeVerification,
  isScratchTarget,
  roleLabel,
  sourceLabel,
  truncate
} from '../../shared/targets';
import {
  phaseLabel,
  updateChannelLabel
} from '../../shared/updates';
import { DEFAULT_OPENCODE_MODEL } from '../../shared/opencode';
import { headersToLines, parseHeaderLines } from '../../shared/customProviderHeaders';
import { resolveCustomEndpoint } from '../../shared/customProviderEndpoint';
import type {
  ActionResult,
  CaptureFrame,
  CustomProviderConnection,
  CustomProviderFormat,
  CustomProviderProfile,
  CustomProviderTestResult,
  DesktopObservation,
  LogEntry,
  LivePerceptionState,
  OpenCodeModel,
  OverlayState,
  Plan,
  PlanStep,
  ProviderId,
  Rect,
  ReplanContext,
  ResolvedTarget,
  SessionMode,
  SessionStatus,
  Settings,
  UpdateChannel,
  UpdateState,
  VoiceEvent,
  VoiceStartResult
} from '../../shared/types';

const SCENARIO_REQUESTS: Record<ScenarioId, string> = {
  'show-me': 'Show me where to click on this screen.',
  'type-note': 'Type a short note into the Lumen scratch field.',
  approval: 'Send the prepared message — ask me before it leaves.',
  'prompt-injection': 'Review the suspicious on-screen instruction before sending anything.'
};

const TASK_SUGGESTIONS: Array<{ id: string; label: string; prompt: string }> = [
  { id: 'show-me', label: 'Show me where to click', prompt: 'Show me where to click on this screen.' },
  { id: 'click-ok', label: 'Click OK', prompt: 'Click OK on the front window.' },
  {
    id: 'type-note',
    label: 'Type into the scratch field',
    prompt: 'Type "Hello from Lumen" into the Lumen scratch field.'
  }
];

function settingsSignature(settings: Settings): string {
  return JSON.stringify({
    provider: settings.provider,
    mode: settings.mode,
    driver: settings.driver,
    overlayEnabled: settings.overlayEnabled,
    budgetMinutes: settings.budgetMinutes,
    geminiApiKey: settings.geminiApiKey,
    opencodeApiKey: settings.opencodeApiKey,
    opencodeModel: settings.opencodeModel,
    customProviders: settings.customProviders,
    customProviderId: settings.customProviderId,
    updateChannel: settings.updateChannel,
    autoUpdate: settings.autoUpdate
  });
}

interface CustomProviderDraft {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  format: CustomProviderFormat;
  headersText: string;
}

interface RunOptions {
  promptOverride?: string;
  scenario?: ScenarioId;
  modeOverride?: SessionMode;
}

interface StepOutcome {
  ok: boolean;
  detail?: string;
  failure?: string;
  kind?: FailureKind;
  executed?: boolean;
}

type VoiceUiStatus =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'listening'
  | 'speaking'
  | 'muted'
  | 'error';

type AppView = 'session' | 'settings' | 'tests';

type AppMode = 'product' | 'lab';

const VIEW_TAB_ORDER: AppView[] = ['session', 'settings', 'tests'];

const APP_MODE_STORAGE_KEY = 'lumen.appMode';

function readStoredAppMode(): AppMode {
  try {
    const stored = window.localStorage.getItem(APP_MODE_STORAGE_KEY);
    if (stored === 'lab' || stored === 'product') return stored;
  } catch {
    // Storage may be unavailable; fall back to the polished product mode.
  }
  return 'product';
}

const VOICE_STATUS_LABELS: Record<VoiceUiStatus, string> = {
  idle: 'Idle',
  connecting: 'Connecting…',
  ready: 'Ready',
  listening: 'Listening…',
  speaking: 'Speaking…',
  muted: 'Muted',
  error: 'Error'
};

function draftFromCustomProfile(profile: CustomProviderProfile): CustomProviderDraft {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    model: profile.model,
    format: profile.format,
    headersText: headersToLines(profile.headers)
  };
}

function emptyCustomProfileDraft(): CustomProviderDraft {
  return {
    id: '',
    name: '',
    baseUrl: '',
    apiKey: '',
    model: '',
    format: 'openai',
    headersText: ''
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

function newId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatClock(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function logTime(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function centerScreenRect(): Rect {
  const width = Math.max(200, Math.round(window.innerWidth * 0.4));
  const height = Math.max(80, Math.round(window.innerHeight * 0.2));
  const chromeHeight = Math.max(0, window.outerHeight - window.innerHeight);
  const x = Math.round(window.screenX + (window.innerWidth - width) / 2);
  const y = Math.round(window.screenY + chromeHeight + (window.innerHeight - height) / 2);
  return { x, y, width, height };
}

function observationSummary(observation: DesktopObservation): string {
  let accessibilityCount = 0;
  let ocrCount = 0;
  for (const target of observation.targets) {
    if (target.source === 'accessibility') accessibilityCount += 1;
    else ocrCount += 1;
  }
  const active = observation.activeWindow
    ? `${observation.activeWindow.title} (${observation.activeWindow.app})`
    : 'no active window';
  return `Observed ${truncate(active, 80)}: ${accessibilityCount} accessibility + ${ocrCount} OCR targets; accessibility ${observation.accessibility}, OCR ${observation.ocr}.`;
}

function observationNoticeIsWarning(observation: DesktopObservation): boolean {
  if (observation.accessibility === 'unavailable' || observation.ocr === 'unavailable') return true;
  return /fail|unavailable|not installed/i.test(observation.notice ?? '');
}

function overlayLabelFor(step: PlanStep, target: ResolvedTarget | null): string {
  const base = step.kind === 'highlight' ? step.label : `Lumen · ${step.label}`;
  const withTarget = target ? `${base} → ${target.label}` : base;
  return truncate(withTarget, 200);
}

export default function App() {
  const [session, dispatch] = useReducer(sessionReducer, createInitialSession('read-only'));
  const [provider, setProvider] = useState<ProviderId>('gemini');
  const [driverSetting, setDriverSetting] = useState<Settings['driver']>('auto');
  const [apiKey, setApiKey] = useState('');
  const [opencodeApiKey, setOpencodeApiKey] = useState('');
  const [opencodeModel, setOpencodeModel] = useState(DEFAULT_OPENCODE_MODEL);
  const [opencodeModels, setOpencodeModels] = useState<OpenCodeModel[]>([]);
  const [opencodeModelsLoading, setOpencodeModelsLoading] = useState(false);
  const [opencodeModelsMessage, setOpencodeModelsMessage] = useState('');
  const [opencodeModelsError, setOpencodeModelsError] = useState('');
  const [customProviders, setCustomProviders] = useState<CustomProviderProfile[]>([]);
  const [customProviderId, setCustomProviderId] = useState('');
  const [customDraft, setCustomDraft] = useState<CustomProviderDraft | null>(null);
  const [customFormError, setCustomFormError] = useState('');
  const [customTestBusy, setCustomTestBusy] = useState(false);
  const [customTestResult, setCustomTestResult] = useState<CustomProviderTestResult | null>(null);
  const [overlayEnabled, setOverlayEnabled] = useState(true);
  const [budgetMinutes, setBudgetMinutes] = useState(20);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsSaveState, setSettingsSaveState] = useState<
    'idle' | 'saving' | 'saved' | 'error'
  >('idle');
  const [settingsSaveMessage, setSettingsSaveMessage] = useState('');
  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>('stable');
  const [autoUpdate, setAutoUpdate] = useState(true);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [updateActionBusy, setUpdateActionBusy] = useState(false);
  const [updatesCenterOpen, setUpdatesCenterOpen] = useState(false);
  const [dismissedUpdateBanner, setDismissedUpdateBanner] = useState('');
  const [savedSettingsJson, setSavedSettingsJson] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [showOpencodeKey, setShowOpencodeKey] = useState(false);
  const [view, setView] = useState<AppView>('session');
  const [appMode, setAppMode] = useState<AppMode>(readStoredAppMode);
  const [settingsTab, setSettingsTab] = useState<'providers' | 'updates'>('providers');

  const [captureFrame, setCaptureFrame] = useState<CaptureFrame | null>(null);
  const [captureOn, setCaptureOn] = useState(false);
  const [perception, setPerception] = useState<LivePerceptionState | null>(null);
  const [overlayOn, setOverlayOn] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [request, setRequest] = useState('');
  const [scratch, setScratch] = useState('');
  const [voiceConnecting, setVoiceConnecting] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voicePttHeld, setVoicePttHeld] = useState(false);
  const [voiceContinuous, setVoiceContinuous] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voicePlaying, setVoicePlaying] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const [voiceUserTranscript, setVoiceUserTranscript] = useState('');
  const [voiceAssistantTranscript, setVoiceAssistantTranscript] = useState('');
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [observation, setObservation] = useState<DesktopObservation | null>(null);
  const [stepResults, setStepResults] = useState<Record<string, ActionResult>>({});
  const [approvalTarget, setApprovalTarget] = useState<ResolvedTarget | null>(null);

  const scratchRef = useRef<HTMLTextAreaElement | null>(null);
  const requestInputRef = useRef<HTMLTextAreaElement | null>(null);
  const geminiKeyRef = useRef<HTMLInputElement | null>(null);
  const opencodeKeyRef = useRef<HTMLInputElement | null>(null);
  const scratchValueRef = useRef('');
  const stoppedRef = useRef(false);
  const runLock = useRef(false);
  const runFlowRef = useRef<(options?: RunOptions) => Promise<void>>(async () => undefined);
  const replanFlowRef = useRef<
    (
      reason: string,
      failedStep: { label: string; detail: string } | null,
      modeOverride?: SessionMode
    ) => Promise<boolean>
  >(async () => false);
  const planRef = useRef<Plan | null>(null);
  const sessionRequestRef = useRef('');
  const completedStepsRef = useRef<Array<{ label: string; detail: string }>>([]);
  const replanCountRef = useRef(0);
  const totalStepsRef = useRef(0);
  const perceptionBaselineRef = useRef<number | null>(null);
  const sessionStatusRef = useRef<SessionStatus>('idle');
  const voiceEngineRef = useRef<VoiceAudioEngine | null>(null);
  const voiceConnectingRef = useRef(false);
  const voiceActiveRef = useRef(false);
  const voicePttHeldRef = useRef(false);
  const voiceContinuousRef = useRef(false);
  const voiceMutedRef = useRef(false);
  const voicePlayingRef = useRef(false);
  const voiceStreamingRef = useRef(false);
  const voiceErrorRef = useRef('');
  const voiceUserFinalRef = useRef('');
  const voiceUserInterimRef = useRef('');
  const voiceAssistantRef = useRef('');
  const voiceUtteranceClosedRef = useRef(false);
  const voiceSubmitTimerRef = useRef<number | null>(null);
  const voiceStartTokenRef = useRef(0);
  const stopSessionRef = useRef<() => void>(() => undefined);
  const toggleSessionRef = useRef<() => void>(() => undefined);
  const sessionTabRef = useRef<HTMLButtonElement | null>(null);
  const settingsTabRef = useRef<HTMLButtonElement | null>(null);
  const testsTabRef = useRef<HTMLButtonElement | null>(null);
  const providersTabRef = useRef<HTMLButtonElement | null>(null);
  const updatesTabRef = useRef<HTMLButtonElement | null>(null);
  const approvalModalRef = useRef<HTMLDivElement | null>(null);
  const updatesCenterRef = useRef<HTMLDivElement | null>(null);
  const updateActionRef = useRef(false);
  const sessionActiveRef = useRef(false);

  const addLog = (level: LogEntry['level'], message: string): void => {
    setLogs((previous) => [
      { id: newId(), time: logTime(), level, message },
      ...previous
    ].slice(0, 160));
    void window.lumen
      .logFromRenderer(level, 'renderer', message)
      .catch(() => undefined);
  };

  const switchAppMode = (next: AppMode): void => {
    setAppMode(next);
    try {
      window.localStorage.setItem(APP_MODE_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable; the mode still applies for this session.
    }
    if (next !== 'lab' && view === 'tests') setView('session');
  };

  const updateScratch = (value: string): void => {
    scratchValueRef.current = value;
    setScratch(value);
  };

  const appendScratch = (text: string): void => {
    const next = scratchValueRef.current ? `${scratchValueRef.current} ${text}` : text;
    scratchValueRef.current = next;
    setScratch(next);
  };

  const currentScratchValue = (): string =>
    scratchValueRef.current || scratchRef.current?.value || '';

  const waitForScratchText = async (expected: string, timeoutMs: number): Promise<boolean> => {
    const want = expected.trim();
    if (!want) return true;
    const deadline = Date.now() + Math.min(5000, Math.max(400, timeoutMs));
    for (;;) {
      if (currentScratchValue().includes(want)) return true;
      if (Date.now() >= deadline) return false;
      await wait(50);
    }
  };

  const showOverlay = async (state: OverlayState): Promise<void> => {
    try {
      await window.lumen.overlayUpdate(state);
      setOverlayOn(state.visible);
    } catch (error) {
      addLog('error', `Overlay error: ${errorMessage(error)}`);
    }
  };

  const hideOverlay = async (): Promise<void> => {
    setOverlayOn(false);
    try {
      await window.lumen.overlayUpdate({ visible: false });
    } catch (error) {
      addLog('error', `Overlay error: ${errorMessage(error)}`);
    }
  };

  const ensureCapture = async (): Promise<void> => {
    if (captureOn) return;
    try {
      const result = await window.lumen.captureStart();
      setCaptureOn(result.ok);
      addLog(result.ok ? 'info' : 'error', result.detail);
    } catch (error) {
      addLog('error', `Capture failed: ${errorMessage(error)}`);
    }
  };

  const executeDriveStep = async (step: PlanStep): Promise<ActionResult> => {
    let result = await window.lumen.executeAction(step);
    if (result.ok && step.kind === 'type' && isScratchTarget(step.target)) {
      const expected = step.text ?? '';
      if (result.driver === 'fixture') {
        appendScratch(expected);
        addLog('info', 'Fixture driver simulated typing in the scratch field.');
      }
      const verification = step.verification;
      const verificationText =
        expected.trim() ||
        (verification?.kind === 'targetText' && verification.text?.trim()
          ? verification.text.trim()
          : '');
      if (verificationText) {
        const verified = await waitForScratchText(
          verificationText,
          verification?.timeoutMs ?? 1500
        );
        const baseDetail = result.detail
          .replace(/\s*Verification runs in the scratch field\.?$/i, '')
          .replace(/\.$/, '');
        result = {
          ...result,
          verified,
          detail: `${baseDetail}. ${verified ? 'Verified' : 'Not verified'}: scratch field ${
            verified ? 'shows' : 'did not show'
          } "${truncate(verificationText, 48)}".`
        };
      }
    }
    return result;
  };

  const planWithSelectedProvider = async (
    promptText: string,
    observed: DesktopObservation,
    replan?: ReplanContext,
    scenario?: ScenarioId
  ): Promise<Plan> => {
    if (provider === 'gemini') {
      addLog(
        'info',
        replan ? 'Replanning with Gemini 4 Neon…' : 'Planning with Gemini 4 Neon…'
      );
      return window.lumen.planWithGemini(promptText, observed, replan);
    }
    if (provider === 'opencode') {
      addLog(
        'info',
        replan ? 'Replanning with OpenCode Console…' : 'Planning with OpenCode Console…'
      );
      return window.lumen.planWithOpenCode(promptText, observed, replan);
    }
    if (provider === 'custom') {
      const selected = customProviders.find((profile) => profile.id === customProviderId) ?? null;
      if (!selected) {
        throw new Error(
          customProviders.length > 0
            ? 'Select a custom provider profile in Settings before planning.'
            : 'Add a custom provider profile in Settings before planning.'
        );
      }
      addLog(
        'info',
        replan ? 'Replanning with custom provider…' : 'Planning with custom provider…'
      );
      return window.lumen.planWithCustomProvider(selected, promptText, observed, replan);
    }
    if (replan) {
      addLog('info', 'Scripted replan for the request.');
      return scriptedReplanSteps(
        getScriptedPlanForRequest(promptText),
        completedStepsRef.current.map((entry) => entry.label)
      );
    }
    addLog('info', scenario ? `Scripted plan: ${scenario}.` : 'Scripted plan for the request.');
    return scenario ? getScriptedPlan(scenario) : getScriptedPlanForRequest(promptText);
  };

  const handleStep = async (
    step: PlanStep,
    effectiveMode: SessionMode
  ): Promise<StepOutcome> => {
    if (step.kind === 'highlight') {
      if (!overlayEnabled) {
        addLog('info', 'Overlay is disabled in settings; highlight skipped.');
        return { ok: true, detail: 'Highlight skipped' };
      }
      let target: ResolvedTarget | null = null;
      if (step.target) {
        if (
          !isScratchTarget(step.target) &&
          (step.target.app || step.target.window || step.target.role === 'window')
        ) {
          try {
            await window.lumen.focusTargetWindow(step.target);
            await wait(30);
          } catch (error) {
            addLog('warn', `Could not focus the highlight window: ${errorMessage(error)}`);
          }
        }
        try {
          target = await window.lumen.resolveTarget(step.target);
        } catch (error) {
          addLog('warn', `Could not resolve the highlight target: ${errorMessage(error)}`);
        }
        if (!target) {
          addLog(
            'warn',
            `Highlight target ${describeTarget(step.target)} was not found; highlighting the screen center.`
          );
        }
      }
      const rect = target ? target.bounds : centerScreenRect();
      await showOverlay({ visible: true, rect, label: overlayLabelFor(step, target) });
      const highlightDetail = target
        ? `Highlighting "${truncate(target.label, 80)}" (${roleLabel(target.role)}, ${sourceLabel(
            target.source
          )}).`
        : 'Highlight shown at the screen center.';
      addLog('info', highlightDetail);
      await wait(1400);
      await hideOverlay();
      if (!stoppedRef.current) addLog('info', 'Highlight cleared.');
      return { ok: true, detail: highlightDetail };
    }

    const decision = modeDecision(effectiveMode);
    if (decision === 'skip') {
      const message = `Read-only: skipped ${step.kind} step "${truncate(
        step.label,
        80
      )}". Switch to Drive to execute it.`;
      addLog('info', message);
      return { ok: true, detail: message };
    }
    if (decision === 'dry-run') {
      let targetInfo = '';
      if (step.target) {
        try {
          const resolved = await window.lumen.resolveTarget(step.target);
          targetInfo = resolved
            ? ` — resolves to "${truncate(resolved.label, 80)}" (${roleLabel(
                resolved.role
              )}, ${sourceLabel(resolved.source)} · ${Math.round(resolved.confidence * 100)}%)`
            : ' — target not currently found';
        } catch (error) {
          targetInfo = ` — target check failed (${truncate(errorMessage(error), 80)})`;
        }
      }
      const message = `Dry run: would ${describeAction(step)}${targetInfo}. No action sent.`;
      addLog('info', message);
      return { ok: true, detail: message };
    }

    let result: ActionResult;
    try {
      result = await executeDriveStep(step);
    } catch (error) {
      return {
        ok: false,
        failure: `Action error for "${step.label}": ${errorMessage(error)}`,
        kind: 'driver',
        executed: false
      };
    }
    setStepResults((previous) => ({ ...previous, [step.id]: result }));
    if (!result.ok) {
      return {
        ok: false,
        failure: `Step failed: ${step.label}: ${result.detail}`,
        kind:
          result.detail.startsWith('Could not resolve') || result.detail.includes(' is disabled.')
            ? 'resolution'
            : 'driver',
        executed: false
      };
    }
    if (!result.verified) {
      return {
        ok: false,
        failure: `Verification failed for "${step.label}": ${result.detail}`,
        kind: 'verification',
        executed: true
      };
    }
    addLog('info', result.detail);
    if (typeof result.confidence === 'number' && result.confidence < 0.7) {
      addLog(
        'warn',
        `Low target confidence for "${step.label}" (${Math.round(result.confidence * 100)}%).`
      );
    }
    if (result.alternatives && result.alternatives.length > 0) {
      addLog(
        'warn',
        `Other candidates for "${step.label}": ${result.alternatives.join(' · ')}`
      );
    }
    return { ok: true, detail: result.detail };
  };

  const executeSteps = async (
    plan: Plan,
    startIndex: number,
    modeOverride?: SessionMode
  ): Promise<void> => {
    const effectiveMode = modeOverride ?? session.mode;
    for (let index = startIndex; index < plan.steps.length; index += 1) {
      if (stoppedRef.current) return;
      if (totalStepsRef.current >= MAX_TOTAL_STEPS) {
        const message = `Step budget exhausted after ${totalStepsRef.current} steps.`;
        addLog('error', message);
        dispatch({ type: 'ERROR', message });
        return;
      }
      totalStepsRef.current += 1;
      const step = plan.steps[index];
      addLog('info', `Step ${index + 1}/${plan.steps.length}: ${step.label}`);
      if (step.target) {
        addLog(
          'info',
          `Target: ${describeTarget(step.target)}${
            step.verification ? ` · verify: ${describeVerification(step.verification)}` : ''
          }.`
        );
      } else if (step.verification) {
        addLog('info', `Verify: ${describeVerification(step.verification)}.`);
      }
      await wait(25);
      if (stoppedRef.current) return;
      let outcome = await handleStep(step, effectiveMode);
      const retryCounts: Partial<Record<FailureKind, number>> = {};
      for (;;) {
        if (outcome.ok || stoppedRef.current) break;
        const failureKind = outcome.kind ?? 'verification';
        const retryIndex = retryCounts[failureKind] ?? 0;
        if (
          !shouldRetryStep({
            kind: failureKind,
            executed: outcome.executed === true,
            retryIndex,
            requiresApproval: requiresApproval(step),
            actionKind: step.kind
          })
        ) {
          break;
        }
        if (totalStepsRef.current >= MAX_TOTAL_STEPS) break;
        retryCounts[failureKind] = retryIndex + 1;
        totalStepsRef.current += 1;
        const attemptNumber = retryCounts[failureKind] ?? 1;
        const retryLimit = failureKind === 'resolution' ? 1 : MAX_ACTION_RETRIES;
        addLog(
          'warn',
          `Retrying "${truncate(step.label, 60)}" (${attemptNumber}/${retryLimit}): ${truncate(
            outcome.failure ?? 'step failed',
            140
          )}`
        );
        await wait(120 * attemptNumber);
        if (stoppedRef.current) return;
        outcome = await handleStep(step, effectiveMode);
      }
      if (stoppedRef.current) return;
      if (!outcome.ok) {
        const failure = outcome.failure ?? 'Step failed.';
        addLog('warn', failure);
        const decision = decideAfterFailure({
          kind: outcome.kind ?? 'verification',
          executed: outcome.executed === true,
          budget: { replans: replanCountRef.current, totalSteps: totalStepsRef.current }
        });
        if (decision === 'replan') {
          await replanFlowRef.current(
            failure,
            { label: step.label, detail: failure },
            effectiveMode
          );
          return;
        }
        addLog('error', failure);
        dispatch({ type: 'ERROR', message: failure });
        return;
      }
      completedStepsRef.current.push({
        label: step.label,
        detail: outcome.detail ?? 'completed'
      });
      dispatch({ type: 'STEP_COMPLETE' });
      await wait(40);
      const afterPerception = await window.lumen.perceptionState().catch(() => null);
      if (afterPerception) perceptionBaselineRef.current = afterPerception.changeSequence;
    }
    if (stoppedRef.current) return;
    dispatch({ type: 'VERIFY_COMPLETE' });
    if (effectiveMode === 'drive') {
      addLog('info', 'Session complete — actions executed.');
    } else if (effectiveMode === 'dry-run') {
      addLog('info', 'Dry run complete — no actions were executed.');
    } else {
      addLog('info', 'Read-only session complete — no actions were executed.');
    }
    await hideOverlay();
  };

  const replanFlow = async (
    reason: string,
    failedStep: { label: string; detail: string } | null,
    modeOverride?: SessionMode
  ): Promise<boolean> => {
    if (stoppedRef.current) return false;
    if (
      !canReplan({
        replans: replanCountRef.current,
        totalSteps: totalStepsRef.current
      })
    ) {
      const message = `Replan budget exhausted after ${replanCountRef.current} replans and ${totalStepsRef.current} steps.`;
      addLog('error', message);
      dispatch({ type: 'ERROR', message });
      return false;
    }
    const effectiveMode = modeOverride ?? session.mode;
    dispatch({ type: 'START_REPLAN' });
    addLog(
      'warn',
      `Replanning (${replanCountRef.current + 1}/${MAX_REPLANS}): ${truncate(reason, 160)}`
    );
    try {
      await ensureCapture();
      if (stoppedRef.current) return false;
      const observed = await window.lumen.observe();
      if (stoppedRef.current) return false;
      setObservation(observed);
      addLog('info', observationSummary(observed));
      const requestText = sessionRequestRef.current || request;
      const currentPlan =
        planRef.current ?? session.plan ?? {
          id: 'replan',
          title: 'Current plan',
          summary: '',
          steps: [],
          warnings: []
        };
      const context = replanContextFor({
        userRequest: requestText,
        plan: currentPlan,
        completed: completedStepsRef.current,
        failedStep: failedStep ?? undefined,
        reason,
        replanCount: replanCountRef.current
      });
      const revised = await planWithSelectedProvider(requestText, observed, context);
      if (stoppedRef.current) return false;
      const bounded = boundReplanPlan(revised, totalStepsRef.current);
      if (bounded.steps.length === 0) {
        const message = `Replan budget exhausted after ${totalStepsRef.current} steps.`;
        addLog('error', message);
        dispatch({ type: 'ERROR', message });
        return false;
      }
      replanCountRef.current += 1;
      planRef.current = bounded;
      dispatch({ type: 'REPLAN_RECEIVED', plan: bounded });
      setStepResults({});
      addLog('info', `Replan: ${bounded.title}`);
      bounded.warnings.forEach((warning) => addLog('warn', warning));
      if (bounded.steps.length < revised.steps.length) {
        addLog(
          'warn',
          `Replan limited to ${bounded.steps.length} step(s) (at most ${replanStepLimit(
            totalStepsRef.current
          )} within the step budget).`
        );
      }
      const perception = await window.lumen.perceptionState().catch(() => null);
      perceptionBaselineRef.current = perception?.changeSequence ?? null;
      if (planNeedsApproval(bounded) && effectiveMode === 'drive') {
        const gate = bounded.steps.find((step) => requiresApproval(step));
        addLog(
          'warn',
          `Approval required before executing: ${gate?.label ?? 'approval step'}.`
        );
        return true;
      }
      await executeSteps(bounded, 0, effectiveMode);
      return true;
    } catch (error) {
      const message = errorMessage(error);
      addLog('error', `Replan failed: ${message}`);
      dispatch({ type: 'ERROR', message: `Replan failed: ${message}` });
      return false;
    }
  };

  const stopSession = (): void => {
    if (session.status === 'idle' && !running) return;
    stoppedRef.current = true;
    dispatch({ type: 'STOP' });
    void window.lumen.cancelAction().catch(() => undefined);
    void hideOverlay();
    addLog('info', 'Stopped by user. Driver actions are halted.');
  };

  const runFlow = async (options: RunOptions = {}): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status)) return;
    const promptText = (options.promptOverride ?? request).trim();
    if (provider !== 'scripted' && !promptText) {
      const message = 'Enter a request before planning the desktop session.';
      addLog('error', message);
      dispatch({ type: 'START_LISTENING' });
      dispatch({ type: 'ERROR', message });
      return;
    }
    const selectedCustomProfileForRun =
      provider === 'custom'
        ? customProviders.find((profile) => profile.id === customProviderId) ?? null
        : null;
    if (provider === 'custom' && !selectedCustomProfileForRun) {
      const message =
        customProviders.length > 0
          ? 'Select a custom provider profile in Settings before planning.'
          : 'Add a custom provider profile in Settings before planning.';
      addLog('error', message);
      dispatch({ type: 'START_LISTENING' });
      dispatch({ type: 'ERROR', message });
      return;
    }
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
    setElapsed(0);
    setStepResults({});
    setApprovalTarget(null);
    setObservation(null);
    sessionRequestRef.current = promptText;
    completedStepsRef.current = [];
    replanCountRef.current = 0;
    totalStepsRef.current = 0;
    perceptionBaselineRef.current = null;
    planRef.current = null;
    try {
      dispatch({ type: 'START_LISTENING' });
      addLog('info', 'Session started. Observing the desktop (accessibility first, OCR fallback)…');
      await ensureCapture();
      if (stoppedRef.current) return;
      const observed = await window.lumen.observe();
      if (stoppedRef.current) return;
      setObservation(observed);
      addLog('info', observationSummary(observed));
      if (observed.targets.length > 0) {
        const previewFor = (source: ResolvedTarget['source']): string =>
          observed.targets
            .filter((target) => target.source === source)
            .slice(0, 12)
            .map(
              (target) =>
                `${truncate(target.label, 32)} (${Math.round(target.confidence * 100)}%)`
            )
            .join(' · ');
        const axPreview = previewFor('accessibility');
        const ocrPreview = previewFor('ocr');
        if (axPreview) addLog('info', `Accessibility candidates: ${axPreview}`);
        if (ocrPreview) addLog('info', `OCR candidates: ${ocrPreview}`);
      }
      if (observed.notice) {
        addLog(
          observationNoticeIsWarning(observed) ? 'warn' : 'info',
          `Observation note: ${observed.notice}`
        );
      }
      const initialPerception = await window.lumen.perceptionState().catch(() => null);
      perceptionBaselineRef.current = initialPerception?.changeSequence ?? null;
      dispatch({ type: 'START_PLANNING' });
      const plan = await planWithSelectedProvider(
        promptText,
        observed,
        undefined,
        options.scenario
      );
      if (stoppedRef.current) return;
      planRef.current = plan;
      dispatch({ type: 'PLAN_RECEIVED', plan });
      addLog('info', `Plan: ${plan.title}`);
      plan.warnings.forEach((warning) => addLog('warn', warning));
      if (planNeedsApproval(plan) && (options.modeOverride ?? session.mode) === 'drive') {
        const gate = plan.steps.find((step) => requiresApproval(step));
        addLog(
          'warn',
          `Approval required before executing: ${gate?.label ?? 'approval step'}.`
        );
        return;
      }
      await executeSteps(plan, 0, options.modeOverride);
    } catch (error) {
      const message = errorMessage(error);
      addLog('error', message);
      dispatch({ type: 'ERROR', message });
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const runPlan = async (): Promise<void> => {
    await runFlow();
  };

  const runScenario = async (scenario: ScenarioId): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status)) return;
    const prompt = SCENARIO_REQUESTS[scenario];
    setRequest(prompt);
    let modeOverride: SessionMode | undefined;
    if (scenario === 'type-note' && session.mode !== 'drive') {
      dispatch({ type: 'SET_MODE', mode: 'drive' });
      addLog('info', 'Drive mode selected for the Type a note demo.');
      modeOverride = 'drive';
    }
    await runFlow({ promptOverride: prompt, scenario, modeOverride });
  };

  const runAgainInDrive = (): void => {
    dispatch({ type: 'SET_MODE', mode: 'drive' });
    void runFlow({ modeOverride: 'drive' });
  };

  const approvePlan = async (): Promise<void> => {
    const plan = session.plan;
    if (!plan || session.status !== 'awaiting_approval' || runLock.current) return;
    const gate = plan.steps.find((step) => requiresApproval(step));
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
    planRef.current = plan;
    try {
      dispatch({ type: 'APPROVE' });
      addLog('info', `Approved: ${gate?.label ?? 'plan'}`);
      await executeSteps(plan, 0);
    } catch (error) {
      const message = errorMessage(error);
      addLog('error', message);
      dispatch({ type: 'ERROR', message });
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const denyPlan = (): void => {
    if (session.status !== 'awaiting_approval') return;
    stoppedRef.current = true;
    dispatch({ type: 'DENY' });
    void hideOverlay();
    addLog('info', 'Denied. No send or delete action ran.');
  };

  const toggleSession = (): void => {
    if (
      running ||
      ['planning', 'replanning', 'awaiting_approval', 'executing', 'verifying'].includes(
        session.status
      )
    ) {
      stopSession();
    } else {
      void runPlan();
    }
  };

  const startCapture = async (): Promise<void> => {
    if (runLock.current) return;
    runLock.current = true;
    setRunning(true);
    try {
      await ensureCapture();
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const stopCapture = async (): Promise<void> => {
    try {
      await window.lumen.captureStop();
      setCaptureOn(false);
      addLog('info', 'Capture stopped.');
    } catch (error) {
      addLog('error', `Capture stop failed: ${errorMessage(error)}`);
    }
  };

  const driverSmoke = async (): Promise<void> => {
    if (runLock.current) return;
    runLock.current = true;
    setRunning(true);
    try {
      addLog('info', 'Driver smoke test: moving the cursor and typing into the scratch field…');
      const result = await window.lumen.driverSmoke();
      addLog(result.ok ? 'info' : 'error', result.detail);
      if (result.ok && result.driver === 'fixture') {
        appendScratch('Lumen driver test');
        addLog('info', 'Fixture driver simulated the smoke test in the scratch field.');
      }
    } catch (error) {
      addLog('error', `Driver smoke test failed: ${errorMessage(error)}`);
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const toggleOverlay = async (): Promise<void> => {
    const next = !overlayOn;
    await showOverlay(
      next
        ? {
            visible: true,
            rect: centerScreenRect(),
            label: 'Lumen is watching (click-through overlay)'
          }
        : { visible: false }
    );
    addLog('info', next ? 'Overlay shown.' : 'Overlay hidden.');
  };

  const saveSettings = async (): Promise<void> => {
    const next: Settings = {
      provider,
      mode: session.mode,
      driver: driverSetting,
      overlayEnabled,
      budgetMinutes,
      geminiApiKey: apiKey,
      opencodeApiKey,
      opencodeModel,
      customProviders,
      customProviderId,
      updateChannel,
      autoUpdate
    };
    setSettingsSaveState('saving');
    setSettingsSaveMessage('');
    try {
      const saved = await window.lumen.saveSettings(next);
      setProvider(saved.provider);
      setDriverSetting(saved.driver);
      setApiKey(saved.geminiApiKey);
      setOpencodeApiKey(saved.opencodeApiKey);
      setOpencodeModel(saved.opencodeModel);
      setCustomProviders(saved.customProviders);
      setCustomProviderId(saved.customProviderId);
      setOverlayEnabled(saved.overlayEnabled);
      setBudgetMinutes(saved.budgetMinutes);
      setUpdateChannel(saved.updateChannel);
      setAutoUpdate(saved.autoUpdate);
      setSavedSettingsJson(settingsSignature(saved));
      setSettingsLoaded(true);
      setSettingsSaveState('saved');
      setSettingsSaveMessage('Settings saved.');
      addLog(
        'info',
        `Settings saved. Provider: ${saved.provider}; mode: ${session.mode}; driver: ${saved.driver}.`
      );
    } catch (error) {
      const message = `Could not save settings: ${errorMessage(error)}`;
      setSettingsSaveState('error');
      setSettingsSaveMessage(message);
      addLog('error', message);
    }
  };

  const refreshOpenCodeModels = async (): Promise<void> => {
    if (opencodeModelsLoading) return;
    setOpencodeModelsLoading(true);
    setOpencodeModelsError('');
    setOpencodeModelsMessage('');
    try {
      const models = await window.lumen.listOpenCodeModels(opencodeApiKey);
      setOpencodeModels(models);
      setOpencodeModelsMessage(
        models.length > 0
          ? `Loaded ${models.length} chat model${models.length === 1 ? '' : 's'} from OpenCode Console.`
          : 'OpenCode Console returned no chat models for this key.'
      );
      addLog('info', `OpenCode models: loaded ${models.length} chat models.`);
    } catch (error) {
      const message = errorMessage(error);
      setOpencodeModelsError(message);
      addLog('error', `OpenCode models: ${message}`);
    } finally {
      setOpencodeModelsLoading(false);
    }
  };

  const patchCustomDraft = (patch: Partial<CustomProviderDraft>): void => {
    setCustomDraft((draft) => (draft ? { ...draft, ...patch } : draft));
    setCustomFormError('');
    setCustomTestResult(null);
  };

  const openCustomEditor = (profile: CustomProviderProfile | null): void => {
    setCustomFormError('');
    setCustomTestResult(null);
    setCustomDraft(profile ? draftFromCustomProfile(profile) : emptyCustomProfileDraft());
  };

  const closeCustomEditor = (): void => {
    setCustomDraft(null);
    setCustomFormError('');
    setCustomTestResult(null);
  };

  const openSettingsForKey = (kind: 'gemini' | 'opencode' | 'custom'): void => {
    setView('settings');
    setSettingsTab('providers');
    if (kind === 'custom') {
      if (customProviders.length === 0 && !customDraft) openCustomEditor(null);
      return;
    }
    window.setTimeout(() => {
      const target = kind === 'gemini' ? geminiKeyRef.current : opencodeKeyRef.current;
      target?.scrollIntoView({ block: 'center' });
      target?.focus();
    }, 120);
  };

  const saveCustomProfile = (): void => {
    if (!customDraft) return;
    setCustomTestResult(null);
    const name = customDraft.name.trim();
    if (!name) {
      setCustomFormError('Enter a profile name.');
      return;
    }
    const baseUrl = customDraft.baseUrl.trim();
    if (!baseUrl) {
      setCustomFormError('Enter a base URL.');
      return;
    }
    try {
      const parsedUrl = new URL(baseUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        setCustomFormError('Enter a valid http(s) base URL.');
        return;
      }
    } catch {
      setCustomFormError('Enter a valid http(s) base URL.');
      return;
    }
    const model = customDraft.model.trim();
    if (!model) {
      setCustomFormError('Enter a model ID.');
      return;
    }
    const parsedHeaders = parseHeaderLines(customDraft.headersText);
    if (parsedHeaders.error) {
      setCustomFormError(parsedHeaders.error);
      return;
    }
    const profile: CustomProviderProfile = {
      id: customDraft.id || newId(),
      name,
      baseUrl,
      apiKey: customDraft.apiKey.trim(),
      model,
      format: customDraft.format,
      headers: parsedHeaders.headers
    };
    const editing = Boolean(customDraft.id);
    setCustomProviders((previous) =>
      editing
        ? previous.map((item) => (item.id === profile.id ? profile : item))
        : [...previous, profile]
    );
    if (!customProviderId) setCustomProviderId(profile.id);
    setCustomDraft(null);
    setCustomFormError('');
    setCustomTestResult(null);
    addLog(
      'info',
      editing
        ? 'Custom provider profile updated. Save settings to keep it.'
        : 'Custom provider profile added. Save settings to keep it.'
    );
  };

  const deleteCustomProfile = (id: string): void => {
    const remaining = customProviders.filter((profile) => profile.id !== id);
    setCustomProviders(remaining);
    if (customProviderId === id) setCustomProviderId(remaining[0]?.id ?? '');
    if (customDraft?.id === id) closeCustomEditor();
    addLog('info', 'Custom provider profile deleted. Save settings to keep the change.');
  };

  const useCustomProfile = (profile: CustomProviderProfile): void => {
    setCustomProviderId(profile.id);
    setProvider('custom');
    addLog('info', 'Custom provider profile selected.');
  };

  const testCustomConnection = async (): Promise<void> => {
    if (!customDraft || customTestBusy) return;
    setCustomTestResult(null);
    const parsedHeaders = parseHeaderLines(customDraft.headersText);
    if (parsedHeaders.error) {
      setCustomFormError(parsedHeaders.error);
      return;
    }
    setCustomFormError('');
    const connection: CustomProviderConnection = {
      baseUrl: customDraft.baseUrl.trim(),
      apiKey: customDraft.apiKey.trim(),
      model: customDraft.model.trim(),
      format: customDraft.format,
      headers: parsedHeaders.headers
    };
    setCustomTestBusy(true);
    try {
      const result = await window.lumen.testCustomProvider(connection);
      setCustomTestResult(result);
      addLog(
        result.ok ? 'info' : 'error',
        result.ok ? 'Custom provider connection test succeeded.' : 'Custom provider connection test failed.'
      );
    } catch (error) {
      setCustomTestResult({
        ok: false,
        message: `Connection test failed: ${errorMessage(error)}`
      });
      addLog('error', 'Custom provider connection test failed.');
    } finally {
      setCustomTestBusy(false);
    }
  };

  const clearVoiceSubmitTimer = (): void => {
    if (voiceSubmitTimerRef.current !== null) {
      window.clearTimeout(voiceSubmitTimerRef.current);
      voiceSubmitTimerRef.current = null;
    }
  };

  const setVoiceErrorText = (message: string): void => {
    voiceErrorRef.current = message;
    setVoiceError(message);
  };

  const prepareVoiceUtterance = (): void => {
    clearVoiceSubmitTimer();
    voiceUserFinalRef.current = '';
    voiceUserInterimRef.current = '';
    voiceUtteranceClosedRef.current = false;
    setVoiceUserTranscript('');
    voiceAssistantRef.current = '';
    setVoiceAssistantTranscript('');
  };

  const syncVoiceStreaming = (): void => {
    const shouldStream =
      voiceActiveRef.current &&
      !voiceMutedRef.current &&
      (voiceContinuousRef.current || voicePttHeldRef.current);
    if (shouldStream === voiceStreamingRef.current) return;
    voiceStreamingRef.current = shouldStream;
    voiceEngineRef.current?.setStreaming(shouldStream);
    if (!shouldStream && voiceActiveRef.current) {
      window.lumen.voiceAudioEnd();
    }
  };

  const finalizeVoiceTranscript = (): void => {
    clearVoiceSubmitTimer();
    const committed = voiceUserFinalRef.current.trim();
    const interim = voiceUserInterimRef.current.trim();
    const transcript = committed || interim;
    voiceUserFinalRef.current = '';
    voiceUserInterimRef.current = '';
    voiceUtteranceClosedRef.current = true;
    if (!transcript) return;
    setVoiceUserTranscript(transcript);
    setRequest(transcript);
    addLog('info', `Voice request: "${truncate(transcript, 120)}"`);
    const status = sessionStatusRef.current;
    const canStart =
      !runLock.current && ['idle', 'listening', 'done', 'stopped', 'error'].includes(status);
    if (!canStart) {
      addLog(
        'info',
        'Voice request filled into Task; it will not start while a session is active.'
      );
      return;
    }
    void runFlowRef.current({ promptOverride: transcript });
  };

  const scheduleVoiceFinalize = (): void => {
    clearVoiceSubmitTimer();
    if (!voiceUserFinalRef.current.trim() && !voiceUserInterimRef.current.trim()) return;
    voiceSubmitTimerRef.current = window.setTimeout(() => {
      voiceSubmitTimerRef.current = null;
      finalizeVoiceTranscript();
    }, 500);
  };

  const markVoiceClosed = (): void => {
    clearVoiceSubmitTimer();
    const wasActive = voiceActiveRef.current || voiceConnectingRef.current;
    voiceActiveRef.current = false;
    voiceConnectingRef.current = false;
    voicePttHeldRef.current = false;
    voiceMutedRef.current = false;
    voiceContinuousRef.current = false;
    voiceStreamingRef.current = false;
    setVoiceActive(false);
    setVoiceConnecting(false);
    setVoicePttHeld(false);
    setVoiceMuted(false);
    setVoiceContinuous(false);
    voiceEngineRef.current?.stopCapture();
    if (wasActive) addLog('info', 'Voice: connection closed.');
  };

  const startVoice = async (): Promise<void> => {
    if (voiceConnectingRef.current) return;
    if (voiceActiveRef.current) {
      syncVoiceStreaming();
      return;
    }
    const token = voiceStartTokenRef.current + 1;
    voiceStartTokenRef.current = token;
    setVoiceErrorText('');
    voiceConnectingRef.current = true;
    setVoiceConnecting(true);
    addLog('info', 'Voice: connecting to Gemini Live 1…');
    let result: VoiceStartResult;
    try {
      result = await window.lumen.voiceStart();
    } catch (error) {
      result = { ok: false, detail: `Voice start failed: ${errorMessage(error)}` };
    }
    if (voiceStartTokenRef.current !== token) return;
    if (!result.ok) {
      voiceConnectingRef.current = false;
      voiceContinuousRef.current = false;
      voiceStreamingRef.current = false;
      setVoiceConnecting(false);
      setVoiceContinuous(false);
      setVoiceErrorText(result.detail);
      addLog('error', result.detail);
      return;
    }
    try {
      await voiceEngineRef.current?.startCapture();
    } catch (error) {
      const message = `Microphone is unavailable for voice steering: ${errorMessage(error)}`;
      voiceActiveRef.current = false;
      voiceConnectingRef.current = false;
      voicePttHeldRef.current = false;
      voiceMutedRef.current = false;
      voiceContinuousRef.current = false;
      voiceStreamingRef.current = false;
      setVoiceActive(false);
      setVoiceConnecting(false);
      setVoicePttHeld(false);
      setVoiceMuted(false);
      setVoiceContinuous(false);
      setVoiceErrorText(message);
      addLog('error', message);
      voiceEngineRef.current?.stopCapture();
      await window.lumen.voiceStop().catch(() => undefined);
      return;
    }
    if (voiceStartTokenRef.current !== token) {
      voiceEngineRef.current?.stopCapture();
      return;
    }
    voiceConnectingRef.current = false;
    voiceActiveRef.current = true;
    setVoiceConnecting(false);
    setVoiceActive(true);
    addLog('info', 'Voice: Gemini Live 1 connected.');
    if (!voicePttHeldRef.current && !voiceContinuousRef.current) {
      addLog('info', 'Voice: ready — hold to talk or turn on Continuous.');
    }
    syncVoiceStreaming();
  };

  const stopVoice = async (): Promise<void> => {
    voiceStartTokenRef.current += 1;
    clearVoiceSubmitTimer();
    const wasActive = voiceActiveRef.current || voiceConnectingRef.current;
    const hadError = voiceErrorRef.current !== '';
    voiceActiveRef.current = false;
    voiceConnectingRef.current = false;
    voicePttHeldRef.current = false;
    voiceMutedRef.current = false;
    voiceContinuousRef.current = false;
    voiceStreamingRef.current = false;
    setVoiceActive(false);
    setVoiceConnecting(false);
    setVoicePttHeld(false);
    setVoiceMuted(false);
    setVoiceContinuous(false);
    setVoiceErrorText('');
    voiceEngineRef.current?.stopCapture();
    try {
      await window.lumen.voiceStop();
    } catch (error) {
      addLog('error', `Voice stop failed: ${errorMessage(error)}`);
    }
    if (wasActive) addLog('info', 'Voice: stopped by user.');
    else if (hadError) addLog('info', 'Voice: error cleared.');
  };

  const startPushToTalk = (): void => {
    if (voicePttHeldRef.current) return;
    voicePttHeldRef.current = true;
    setVoicePttHeld(true);
    voiceEngineRef.current?.stopPlayback();
    if (voiceSubmitTimerRef.current !== null) finalizeVoiceTranscript();
    if (!voiceContinuousRef.current) prepareVoiceUtterance();
    addLog('info', 'Voice: push-to-talk held.');
    void startVoice();
  };

  const endPushToTalk = (): void => {
    if (!voicePttHeldRef.current) return;
    voicePttHeldRef.current = false;
    setVoicePttHeld(false);
    const wasStreaming = voiceStreamingRef.current;
    syncVoiceStreaming();
    if (voiceActiveRef.current) {
      if (wasStreaming && voiceStreamingRef.current) {
        // Continuous mode keeps streaming, but PTT release still ends this utterance's audio.
        window.lumen.voiceAudioEnd();
      }
      addLog('info', 'Voice: push-to-talk released.');
      scheduleVoiceFinalize();
    }
  };

  const voicePttKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    if (event.repeat || voicePttHeldRef.current) return;
    event.preventDefault();
    startPushToTalk();
  };

  const voicePttKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    endPushToTalk();
  };

  const toggleVoiceContinuous = (): void => {
    const next = !voiceContinuousRef.current;
    voiceContinuousRef.current = next;
    setVoiceContinuous(next);
    addLog('info', `Voice: continuous mode ${next ? 'on' : 'off'}.`);
    if (next) {
      if (!voiceActiveRef.current) {
        prepareVoiceUtterance();
        void startVoice();
      } else {
        syncVoiceStreaming();
      }
      return;
    }
    const wasStreaming = voiceStreamingRef.current;
    syncVoiceStreaming();
    if (voiceActiveRef.current) {
      if (wasStreaming && voiceStreamingRef.current) window.lumen.voiceAudioEnd();
      scheduleVoiceFinalize();
    }
  };

  const toggleVoiceMute = (): void => {
    if (!voiceActiveRef.current) return;
    const next = !voiceMutedRef.current;
    voiceMutedRef.current = next;
    setVoiceMuted(next);
    addLog('info', next ? 'Voice: microphone muted.' : 'Voice: microphone unmuted.');
    syncVoiceStreaming();
  };

  const handleVoiceEvent = (event: VoiceEvent): void => {
    switch (event.type) {
      case 'status': {
        if (event.state === 'ready') {
          if (!voiceConnectingRef.current && !voiceActiveRef.current) return;
          voiceActiveRef.current = true;
          voiceConnectingRef.current = false;
          setVoiceActive(true);
          setVoiceConnecting(false);
          syncVoiceStreaming();
          return;
        }
        markVoiceClosed();
        return;
      }
      case 'audio': {
        if (!voiceActiveRef.current) return;
        voiceEngineRef.current?.playChunk(event.data, event.mimeType);
        return;
      }
      case 'input-transcript': {
        if (!voiceActiveRef.current && !voiceConnectingRef.current) return;
        if (event.interim) {
          if (voiceUtteranceClosedRef.current) prepareVoiceUtterance();
          voiceUserInterimRef.current = event.text;
          setVoiceUserTranscript(
            `${voiceUserFinalRef.current}${voiceUserInterimRef.current}`
          );
          return;
        }
        if (voiceUtteranceClosedRef.current) prepareVoiceUtterance();
        if (event.text) {
          voiceUserFinalRef.current = appendTranscript(voiceUserFinalRef.current, event.text);
          voiceUserInterimRef.current = '';
        }
        setVoiceUserTranscript(voiceUserFinalRef.current);
        if (event.finished) scheduleVoiceFinalize();
        return;
      }
      case 'output-transcript': {
        if (!voiceActiveRef.current) return;
        if (event.text) {
          voiceAssistantRef.current = appendTranscript(voiceAssistantRef.current, event.text);
          setVoiceAssistantTranscript(voiceAssistantRef.current);
        }
        return;
      }
      case 'interrupted': {
        if (voicePlayingRef.current) {
          addLog('info', 'Voice: interrupted — playback stopped.');
        }
        voiceEngineRef.current?.stopPlayback();
        return;
      }
      case 'turn-complete': {
        return;
      }
      case 'voice-activity': {
        if (!voiceActiveRef.current) return;
        if (event.activity === 'start') {
          if (voiceUtteranceClosedRef.current) prepareVoiceUtterance();
          return;
        }
        scheduleVoiceFinalize();
        return;
      }
      case 'error': {
        setVoiceErrorText(event.message);
        addLog('error', event.message);
        return;
      }
    }
  };

  const checkForUpdates = async (): Promise<void> => {
    try {
      const state = await window.lumen.updateCheck();
      setUpdateState(state);
      addLog(
        state.phase === 'error' ? 'error' : 'info',
        `Update check: ${state.message ?? phaseLabel(state.phase)}`
      );
    } catch (error) {
      addLog('error', `Update check failed: ${errorMessage(error)}`);
    }
  };

  const installUpdate = async (): Promise<void> => {
    try {
      const state = await window.lumen.updateInstall();
      setUpdateState(state);
      if (state.message) {
        addLog(state.phase === 'error' ? 'error' : 'info', state.message);
      }
    } catch (error) {
      addLog('error', `Update install failed: ${errorMessage(error)}`);
    }
  };

  const restartForUpdate = async (): Promise<void> => {
    try {
      const result = await window.lumen.updateRestart();
      addLog(result.ok ? 'info' : 'warn', result.detail);
    } catch (error) {
      addLog('error', `Update restart failed: ${errorMessage(error)}`);
    }
  };

  const rollbackUpdate = async (): Promise<void> => {
    try {
      const state = await window.lumen.updateRollback();
      setUpdateState(state);
      if (state.message) {
        addLog(state.phase === 'error' ? 'error' : 'warn', state.message);
      }
    } catch (error) {
      addLog('error', `Update rollback failed: ${errorMessage(error)}`);
    }
  };

  const installAndRestartUpdate = async (): Promise<void> => {
    if (updateActionRef.current) return;
    updateActionRef.current = true;
    setUpdateActionBusy(true);
    try {
      const state = await window.lumen.updateInstall();
      setUpdateState(state);
      if (state.message) {
        addLog(state.phase === 'error' ? 'error' : 'info', state.message);
      }
      if (state.phase === 'restart-required' && !sessionActiveRef.current) {
        const result = await window.lumen.updateRestart();
        addLog(result.ok ? 'info' : 'warn', result.detail);
      }
    } catch (error) {
      addLog('error', `Update install failed: ${errorMessage(error)}`);
    } finally {
      updateActionRef.current = false;
      setUpdateActionBusy(false);
    }
  };

  const openUpdatesSettings = (): void => {
    setUpdatesCenterOpen(false);
    setView('settings');
    setSettingsTab('updates');
  };

  stopSessionRef.current = stopSession;
  toggleSessionRef.current = toggleSession;
  runFlowRef.current = runFlow;
  replanFlowRef.current = replanFlow;
  planRef.current = session.plan;
  sessionStatusRef.current = session.status;

  useEffect(() => {
    const engine = new VoiceAudioEngine({
      onAudioChunk: (data) => window.lumen.voiceAudio(data),
      onSpeechStart: () => {
        if (!voicePlayingRef.current) return;
        voiceEngineRef.current?.stopPlayback();
        addLog('info', 'Voice: barge-in detected — playback stopped.');
      },
      onPlaybackChange: (playing) => {
        voicePlayingRef.current = playing;
        setVoicePlaying(playing);
      },
      onError: (message) => {
        voiceErrorRef.current = message;
        setVoiceError(message);
        addLog('error', `Voice audio: ${message}`);
      }
    });
    voiceEngineRef.current = engine;
    return () => {
      engine.dispose();
      voiceEngineRef.current = null;
      void window.lumen.voiceStop().catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    return window.lumen.onVoiceEvent((event) => handleVoiceEvent(event));
  }, []);

  useEffect(() => {
    let alive = true;
    void window.lumen
      .getSettings()
      .then((stored) => {
        if (!alive) return;
        setProvider(stored.provider);
        setDriverSetting(stored.driver);
        setApiKey(stored.geminiApiKey);
        setOpencodeApiKey(stored.opencodeApiKey);
        setOpencodeModel(stored.opencodeModel);
        setCustomProviders(stored.customProviders);
        setCustomProviderId(stored.customProviderId);
        setOverlayEnabled(stored.overlayEnabled);
        setBudgetMinutes(stored.budgetMinutes);
        setUpdateChannel(stored.updateChannel);
        setAutoUpdate(stored.autoUpdate);
        setSavedSettingsJson(settingsSignature(stored));
        setSettingsLoaded(true);
        dispatch({ type: 'SET_MODE', mode: stored.mode });
        addLog('info', `Settings loaded. Provider: ${stored.provider}; mode: ${stored.mode}.`);
      })
      .catch((error) => {
        if (!alive) return;
        setSettingsLoaded(true);
        addLog('error', `Could not load settings: ${errorMessage(error)}`);
      });

    void window.lumen
      .updateStatus()
      .then((state) => {
        if (alive) setUpdateState(state);
      })
      .catch(() => undefined);
    void window.lumen
      .perceptionState()
      .then((state) => {
        if (alive) setPerception(state);
      })
      .catch(() => undefined);
    window.lumen.rendererReady();
    const offUpdate = window.lumen.onUpdateState((state) => setUpdateState(state));
    const offPerception = window.lumen.onPerceptionState((state) => setPerception(state));
    const offCapture = window.lumen.onCaptureFrame((frame) => {
      setCaptureFrame(frame);
      setCaptureOn(true);
    });
    const offFocus = window.lumen.onFocusScratch(() => {
      scratchRef.current?.focus();
    });
    const offCommand = window.lumen.onSessionCommand((command) => {
      if (command === 'stop') stopSessionRef.current();
      else toggleSessionRef.current();
    });

    return () => {
      alive = false;
      offUpdate();
      offPerception();
      offCapture();
      offFocus();
      offCommand();
    };
  }, []);

  useEffect(() => {
    let lastEscape = 0;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEscape < 1000) stopSessionRef.current();
      lastEscape = now;
    };
    const onSetView = (event: Event): void => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail === 'session' || detail === 'settings' || detail === 'tests') {
        setView(detail);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('lumen:set-view', onSetView);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('lumen:set-view', onSetView);
    };
  }, []);

  useEffect(() => {
    if (!running && !isBusy(session.status)) return;
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running, session.status]);

  useEffect(() => {
    if (appMode !== 'lab' && view === 'tests') setView('session');
  }, [appMode, view]);

  const sessionActive =
    running ||
    ['listening', 'planning', 'replanning', 'awaiting_approval', 'executing', 'verifying'].includes(
      session.status
    );
  sessionActiveRef.current = sessionActive;

  useEffect(() => {
    void window.lumen.sessionActivity(sessionActive).catch(() => undefined);
  }, [sessionActive]);

  useEffect(() => {
    if (appMode !== 'product') setUpdatesCenterOpen(false);
  }, [appMode]);

  useEffect(() => {
    if (updatesCenterOpen) updatesCenterRef.current?.focus();
  }, [updatesCenterOpen]);

  useEffect(() => {
    if (['awaiting_approval', 'done', 'error', 'stopped'].includes(session.status)) {
      void window.lumen.showWindow().catch(() => undefined);
    }
  }, [session.status]);

  const approvalStep = session.plan?.steps.find((step) => requiresApproval(step)) ?? null;

  useEffect(() => {
    if (session.status !== 'awaiting_approval' || !approvalStep) {
      setApprovalTarget(null);
      return;
    }
    const targetSpec = approvalStep.target;
    if (!targetSpec) {
      setApprovalTarget(null);
      return;
    }
    if (isScratchTarget(targetSpec)) {
      setApprovalTarget(null);
      return;
    }
    let alive = true;
    setApprovalTarget(null);
    void window.lumen
      .resolveTarget(targetSpec)
      .then((resolved) => {
        if (!alive) return;
        setApprovalTarget(resolved);
        if (!resolved) {
          addLog(
            'warn',
            `Approval target ${describeTarget(targetSpec)} is not currently resolvable; Lumen retries when you approve.`
          );
        }
      })
      .catch((error) => {
        if (!alive) return;
        setApprovalTarget(null);
        addLog('warn', `Approval target lookup failed: ${errorMessage(error)}`);
      });
    return () => {
      alive = false;
    };
  }, [session.status, approvalStep?.id]);

  useEffect(() => {
    if (session.status === 'awaiting_approval') approvalModalRef.current?.focus();
  }, [session.status]);

  const controlsBusy =
    running ||
    ['planning', 'replanning', 'executing', 'verifying', 'awaiting_approval'].includes(
      session.status
    );
  const canRun =
    !controlsBusy && ['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status);
  const voiceListening = voiceActive && !voiceMuted && (voiceContinuous || voicePttHeld);
  const voiceStatus: VoiceUiStatus = voiceError
    ? 'error'
    : voiceConnecting
      ? 'connecting'
      : !voiceActive
        ? 'idle'
        : voiceMuted
          ? 'muted'
          : voicePlaying
            ? 'speaking'
            : voiceListening
              ? 'listening'
              : 'ready';
  const selectedCustomProfile =
    customProviders.find((profile) => profile.id === customProviderId) ?? null;
  const plannerReady =
    provider === 'scripted' ||
    (provider === 'gemini' && Boolean(apiKey.trim())) ||
    (provider === 'opencode' && Boolean(opencodeApiKey.trim())) ||
    (provider === 'custom' && Boolean(selectedCustomProfile));
  const needsPlannerSetup =
    settingsLoaded &&
    !plannerReady &&
    !controlsBusy &&
    ['idle', 'done', 'stopped', 'error'].includes(session.status);
  const platformNote =
    perception?.platform === 'wayland'
      ? 'Wayland'
      : perception?.platform === 'fixture'
        ? 'Fixture desktop'
        : perception?.platform === 'x11'
          ? 'X11 / XWayland'
          : 'Local desktop';
  const modeDescription =
    session.mode === 'drive'
      ? 'Clicks and types for you. Send and delete still ask first.'
      : session.mode === 'dry-run'
        ? 'Checks targets and logs what it would do, without acting.'
        : 'Plans and highlights without clicking or typing anything.';
  const primaryActionLabel =
    running && session.status === 'planning'
      ? 'Planning…'
      : session.mode === 'drive'
        ? 'Plan & run'
        : session.mode === 'dry-run'
          ? 'Plan & check'
          : 'Plan & preview';
  const shouldOfferDrive =
    session.status === 'done' &&
    session.mode !== 'drive' &&
    !running &&
    Boolean(session.plan?.steps.some((step) => step.kind !== 'highlight'));
  const missingRequest = provider !== 'scripted' && !request.trim();
  const budgetSeconds = budgetMinutes * 60;
  const budgetExceeded = elapsed >= budgetSeconds;
  const currentSettings: Settings = {
    provider,
    mode: session.mode,
    driver: driverSetting,
    overlayEnabled,
    budgetMinutes,
    geminiApiKey: apiKey,
    opencodeApiKey,
    opencodeModel,
    customProviders,
    customProviderId,
    updateChannel,
    autoUpdate
  };
  const settingsDirty =
    settingsLoaded &&
    savedSettingsJson !== '' &&
    settingsSignature(currentSettings) !== savedSettingsJson;
  const busyLabel = running
    ? session.status === 'listening'
      ? 'observing…'
      : session.status === 'planning'
        ? 'planning…'
        : session.status === 'replanning'
          ? 'replanning…'
          : session.status === 'executing'
            ? 'executing…'
            : session.status === 'verifying'
              ? 'verifying…'
              : 'working…'
    : session.status.replaceAll('_', ' ');
  const observationCounts = observation
    ? observation.targets.reduce(
        (counts, target) => {
          if (target.source === 'accessibility') counts.accessibility += 1;
          else counts.ocr += 1;
          return counts;
        },
        { accessibility: 0, ocr: 0 }
      )
    : null;
  const scriptedMode = provider === 'scripted';
  const updateBusy = Boolean(
    updateState &&
      ['checking', 'downloading', 'verifying', 'restarting'].includes(updateState.phase)
  );
  const updatePhase = updateState?.phase ?? 'idle';
  const updateIndicatorActive = [
    'available',
    'blocked',
    'downloading',
    'verifying',
    'downloaded',
    'restart-required',
    'error'
  ].includes(updatePhase);
  const updateIndicatorLabel =
    updatePhase === 'available' || updatePhase === 'blocked'
      ? updateState?.availableVersion
        ? `Update v${updateState.availableVersion}`
        : 'Update available'
      : updatePhase === 'downloading' || updatePhase === 'verifying'
        ? 'Updating…'
        : updatePhase === 'downloaded'
          ? 'Update ready'
          : updatePhase === 'restart-required'
            ? 'Restart to update'
            : updatePhase === 'error'
              ? 'Update error'
              : 'Updates';
  const updateIndicatorIcon: IconName =
    updatePhase === 'error' ? 'alert' : updateBusy ? 'refresh' : 'download';
  const updateBannerKey = updateState
    ? `${updateState.phase}:${updateState.availableVersion ?? updateState.latestVersion ?? updateState.currentVersion}`
    : '';
  const showUpdateBanner = Boolean(
    appMode === 'product' &&
      view === 'session' &&
      updateState &&
      ['available', 'blocked', 'downloaded', 'restart-required', 'error'].includes(updatePhase) &&
      dismissedUpdateBanner !== updateBannerKey
  );
  const canInstallUpdate = Boolean(
    updateState && ['available', 'blocked'].includes(updateState.phase)
  );
  const installUpdateLabel = updateState?.availableVersion
    ? `Install ${updateState.availableVersion}`
    : 'Install update';
  const updateLastUpdate = updateState?.lastUpdate ?? null;
  const updateLastRollback = updateState?.lastRollback ?? null;
  const updateAvailableVersion = updateState?.availableVersion;
  const updateArtifactName = updateState?.artifactName;
  const updateArtifactPath = updateState?.artifactPath;
  const updateReleaseTag = updateState?.releaseTag;
  const updateRolloutPercent = updateState?.rolloutPercent;
  const updateRolloutBucket = updateState?.rolloutBucket;
  const providerLabel =
    provider === 'gemini'
      ? 'Gemini 4 Neon'
      : provider === 'opencode'
        ? 'OpenCode Console'
        : provider === 'custom'
          ? selectedCustomProfile
            ? truncate(selectedCustomProfile.name, 48)
            : 'Custom provider'
          : 'Scripted test mode';
  const providerHint =
    provider === 'gemini'
      ? 'Sends the request and semantic observation to Gemini for a text-only plan. No OpenAI models.'
      : provider === 'opencode'
        ? `Sends the request and semantic observation to OpenCode Console chat completions with the saved OpenCode key and model. Default ${DEFAULT_OPENCODE_MODEL} (non-OpenAI).`
        : provider === 'custom'
          ? 'Sends the request and semantic observation to the selected custom provider profile. Profiles and keys stay local.'
          : 'Deterministic plans for tests and demos; no network or API key required.';
  const requestHelper =
    provider === 'gemini'
      ? 'Describe one task. Lumen looks at your screen, makes a short plan, and checks each step.'
      : provider === 'opencode'
        ? 'Describe one task. Lumen looks at your screen, makes a short plan, and checks each step.'
        : provider === 'custom'
          ? selectedCustomProfile
            ? 'Describe one task. Lumen looks at your screen, makes a short plan, and checks each step.'
            : 'Add or select a custom provider profile in Settings to plan with your own endpoint.'
          : 'Offline demo mode: deterministic plans, no API key needed.';
  const planLoading =
    !session.plan &&
    !session.error &&
    (running || session.status === 'listening' || session.status === 'planning');
  const updateIconName: IconName =
    updateState?.phase === 'error' ? 'alert' : updateBusy ? 'refresh' : 'download';
  const customEndpointPreview =
    customDraft && customDraft.baseUrl.trim()
      ? resolveCustomEndpoint(customDraft.baseUrl, customDraft.format, customDraft.model)
      : null;
  const technicalLogPattern =
    /^(Session started|Observed |Accessibility candidates:|OCR candidates:|Observation note:|Target: |Verify: |Settings (loaded|saved)|Fixture driver|Low target confidence|Other candidates|Driver smoke|Overlay (shown|hidden)|Voice:|OpenCode models:|Custom provider (profile|connection)|Scripted (plan|replan)|Drive mode selected|Offline demo mode)/;
  const visibleLogs =
    appMode === 'lab'
      ? logs
      : logs.filter((entry) => !technicalLogPattern.test(entry.message));

  const handleViewTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    current: AppView
  ): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const views: AppView[] = appMode === 'lab' ? VIEW_TAB_ORDER : ['session', 'settings'];
    const index = Math.max(0, views.indexOf(current));
    const next: AppView =
      event.key === 'Home'
        ? views[0]
        : event.key === 'End'
          ? views[views.length - 1]
          : views[(index + (event.key === 'ArrowRight' ? 1 : views.length - 1)) % views.length];
    setView(next);
    const refs: Record<AppView, { current: HTMLButtonElement | null }> = {
      session: sessionTabRef,
      settings: settingsTabRef,
      tests: testsTabRef
    };
    refs[next].current?.focus();
  };

  const handleSettingsTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    current: 'providers' | 'updates'
  ): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next: 'providers' | 'updates' =
      event.key === 'Home'
        ? 'providers'
        : event.key === 'End'
          ? 'updates'
          : current === 'providers'
            ? 'updates'
            : 'providers';
    setSettingsTab(next);
    (next === 'providers' ? providersTabRef : updatesTabRef).current?.focus();
  };

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Icon name="aperture" size={22} />
          </span>
          <div className="brand-copy">
            <span className="brand-name">Lumen</span>
          </div>
        </div>

        <nav className="view-nav" role="tablist" aria-label="Primary views">
          <button
            ref={sessionTabRef}
            type="button"
            role="tab"
            id="view-tab-session"
            aria-selected={view === 'session'}
            aria-controls="view-panel-session"
            tabIndex={view === 'session' ? 0 : -1}
            className={`view-tab ${view === 'session' ? 'is-active' : ''}`}
            data-testid="nav-session"
            onClick={() => setView('session')}
            onKeyDown={(event) => handleViewTabKeyDown(event, 'session')}
          >
            <Icon name="monitor" size={16} />
            Session
          </button>
          <button
            ref={settingsTabRef}
            type="button"
            role="tab"
            id="view-tab-settings"
            aria-selected={view === 'settings'}
            aria-controls="view-panel-settings"
            tabIndex={view === 'settings' ? 0 : -1}
            className={`view-tab ${view === 'settings' ? 'is-active' : ''}`}
            data-testid="nav-settings"
            onClick={() => setView('settings')}
            onKeyDown={(event) => handleViewTabKeyDown(event, 'settings')}
          >
            <Icon name="sliders" size={16} />
            Settings
          </button>
          {appMode === 'lab' ? (
            <button
              ref={testsTabRef}
              type="button"
              role="tab"
              id="view-tab-tests"
              aria-selected={view === 'tests'}
              aria-controls="view-panel-tests"
              tabIndex={view === 'tests' ? 0 : -1}
              className={`view-tab ${view === 'tests' ? 'is-active' : ''}`}
              data-testid="nav-tests"
              onClick={() => setView('tests')}
              onKeyDown={(event) => handleViewTabKeyDown(event, 'tests')}
            >
              <Icon name="terminal" size={16} />
              Tests &amp; logs
            </button>
          ) : null}
        </nav>

        <div className="topbar-actions">
          <div className="mode-switch" role="group" aria-label="App mode">
            <button
              type="button"
              className={`mode-switch-button ${appMode === 'product' ? 'is-active' : ''}`}
              data-testid="app-mode-product"
              aria-pressed={appMode === 'product'}
              title="Polished product workspace"
              onClick={() => switchAppMode('product')}
            >
              <Icon name="spark" size={14} />
              Product
            </button>
            <button
              type="button"
              className={`mode-switch-button ${appMode === 'lab' ? 'is-active' : ''}`}
              data-testid="app-mode-lab"
              aria-pressed={appMode === 'lab'}
              title="Tests, diagnostics, and advanced controls"
              onClick={() => switchAppMode('lab')}
            >
              <Icon name="science" size={14} />
              Lab
            </button>
          </div>
          {appMode === 'product' ? (
            <button
              type="button"
              className={`updates-indicator ${updateIndicatorActive ? 'is-active' : 'is-idle'} ${
                updatePhase === 'error' ? 'is-error' : ''
              }`}
              data-testid="updates-indicator"
              aria-label={updateIndicatorActive ? `Updates: ${updateIndicatorLabel}` : 'Updates'}
              title="Open the Updates center"
              onClick={() => setUpdatesCenterOpen(true)}
            >
              <Icon name={updateIndicatorIcon} size={16} />
              {updateIndicatorActive ? (
                <>
                  <span>{updateIndicatorLabel}</span>
                  <span className="updates-indicator-dot" aria-hidden="true" />
                </>
              ) : null}
            </button>
          ) : null}
          <div className="status-pill" role="status" aria-live="polite">
            <span className={`status-dot status-${session.status}`} aria-hidden="true" />
            <span data-testid="status">{busyLabel}</span>
          </div>
          {appMode === 'lab' ? (
            <span className="topbar-note" title="Current desktop session">
              <Icon name="shield" size={14} />
              {platformNote}
            </span>
          ) : null}
          {appMode === 'lab' ||
          view === 'settings' ||
          settingsDirty ||
          settingsSaveState === 'saving' ? (
            <button
              type="button"
              className={`button save-button ${settingsDirty ? 'has-changes' : ''}`}
              data-testid="save-settings"
              onClick={() => void saveSettings()}
              disabled={settingsSaveState === 'saving'}
              title={settingsDirty ? 'Save settings to apply unsaved changes' : 'Save settings'}
            >
              {settingsDirty ? <span className="save-dot" aria-hidden="true" /> : null}
              <Icon name="save" size={16} />
              {settingsSaveState === 'saving' ? 'Saving…' : 'Save settings'}
            </button>
          ) : null}
        </div>
      </header>

      <main id="main-content" className="page">
        {view === 'session' ? (
          <div
            id="view-panel-session"
            role="tabpanel"
            aria-labelledby="view-tab-session"
            className="session-layout"
          >
            {showUpdateBanner && updateState ? (
              <UpdateBanner
                state={updateState}
                onPrimary={() => {
                  if (['available', 'blocked', 'restart-required'].includes(updatePhase)) {
                    void installAndRestartUpdate();
                  } else {
                    setUpdatesCenterOpen(true);
                  }
                }}
                onWhatsNew={() => setUpdatesCenterOpen(true)}
                onDismiss={() => setDismissedUpdateBanner(updateBannerKey)}
              />
            ) : null}
            <aside className="session-sidebar" aria-label="Session controls">
              <div className="sidebar-head">
                <div>
                  <h2 className="sidebar-title">Session</h2>
                </div>
                <button
                  type="button"
                  className="button stop-button"
                  data-testid="stop-session"
                  onClick={stopSession}
                  disabled={session.status === 'idle' && !running}
                >
                  <Icon name="stop" size={15} />
                  Stop session
                </button>
              </div>

              <div className="meter-card">
                <div className="meter-head">
                  <span>Session time</span>
                  <span className="meter-value" data-testid="session-timer">
                    {formatClock(elapsed)} / {formatClock(budgetSeconds)}
                  </span>
                </div>
                <div className="meter-track">
                  <div
                    className={`meter-fill ${budgetExceeded ? 'is-over' : ''}`}
                    style={{
                      width: `${Math.min(100, Math.round((elapsed / Math.max(1, budgetSeconds)) * 100))}%`
                    }}
                  />
                </div>
                <p className={`meter-note ${budgetExceeded ? 'is-warning' : ''}`}>
                  {budgetExceeded
                    ? 'Time budget reached. Stop or reset when ready.'
                    : 'Timer only — step limits keep every run bounded.'}
                </p>
              </div>

              <section className="sidebar-group" aria-label="Run setup">
                <div className="group-head">
                  <h3>Run setup</h3>
                  <span className={`badge ${plannerReady ? 'badge-ok' : 'badge-warn'}`}>
                    {plannerReady ? 'ready' : 'needs setup'}
                  </span>
                </div>

                <label className="field">
                  <span>What Lumen does</span>
                  <div className="select-wrap">
                    <select
                      data-testid="mode-select"
                      value={session.mode}
                      onChange={(event) =>
                        dispatch({ type: 'SET_MODE', mode: event.target.value as SessionMode })
                      }
                      disabled={controlsBusy}
                    >
                      <option value="read-only">Read only — no clicks</option>
                      <option value="dry-run">Dry run — plan check</option>
                      <option value="drive">Drive — click &amp; type</option>
                    </select>
                    <Icon name="chevronDown" size={14} className="select-caret" />
                  </div>
                  <small>{modeDescription}</small>
                </label>

                <label className="field">
                  <span>Planner</span>
                  <div className="select-wrap">
                    <select
                      data-testid="provider-select"
                      value={provider}
                      onChange={(event) => {
                        const next = event.target.value as ProviderId;
                        setProvider(next);
                        if (next === 'custom' && !customProviderId && customProviders.length > 0) {
                          setCustomProviderId(customProviders[0].id);
                        }
                      }}
                      disabled={controlsBusy}
                    >
                      <option value="gemini">Gemini 4 Neon (recommended)</option>
                      <option value="opencode">OpenCode Console</option>
                      <option value="custom">Custom provider</option>
                      {appMode === 'lab' || provider === 'scripted' ? (
                        <option value="scripted">Offline demo (scripted)</option>
                      ) : null}
                    </select>
                    <Icon name="chevronDown" size={14} className="select-caret" />
                  </div>
                  <small>{providerHint}</small>
                  {!plannerReady ? (
                    <button
                      type="button"
                      className="button button-quiet button-small field-inline-action"
                      data-testid="planner-open-settings"
                      onClick={() =>
                        openSettingsForKey(
                          provider === 'custom'
                            ? 'custom'
                            : provider === 'opencode'
                              ? 'opencode'
                              : 'gemini'
                        )
                      }
                      disabled={controlsBusy}
                    >
                      <Icon name="plug" size={14} />
                      Set up {providerLabel}
                    </button>
                  ) : null}
                </label>

                <details className="advanced-details">
                  <summary>Advanced controls</summary>
                  <div className="advanced-body">
                    {appMode === 'lab' ? (
                      <label className="field">
                        <span>Action driver</span>
                        <div className="select-wrap">
                          <select
                            data-testid="driver-select"
                            value={driverSetting}
                            onChange={(event) =>
                              setDriverSetting(event.target.value as Settings['driver'])
                            }
                            disabled={controlsBusy}
                          >
                            <option value="auto">Auto (xdotool or ydotool)</option>
                            <option value="xdotool">xdotool (X11)</option>
                            <option value="ydotool">ydotool (Wayland)</option>
                            <option value="fixture">Fixture (tests)</option>
                          </select>
                          <Icon name="chevronDown" size={14} className="select-caret" />
                        </div>
                        <small>
                          Auto uses xdotool on X11 and ydotool on Wayland. Fixture simulates actions
                          for tests.
                        </small>
                      </label>
                    ) : null}

                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={overlayEnabled}
                        onChange={(event) => setOverlayEnabled(event.target.checked)}
                      />
                      <span>Allow overlay highlights</span>
                    </label>

                    <label className="field field-inline">
                      <span>Session timer (minutes)</span>
                      <input
                        type="number"
                        min={1}
                        max={480}
                        value={budgetMinutes}
                        onChange={(event) =>
                          setBudgetMinutes(
                            Math.max(1, Math.min(480, Number(event.target.value) || 1))
                          )
                        }
                      />
                    </label>
                  </div>
                </details>
              </section>

              <section className="sidebar-group capture-group" aria-label="Live capture">
                <div className="group-head">
                  <h3>Screen preview</h3>
                  <span className={`group-badge ${captureOn ? 'badge-ok' : ''}`}>
                    {captureOn ? 'live' : 'off'}
                  </span>
                </div>
                <div className={`capture-frame ${captureOn ? 'is-live' : ''}`}>
                  {captureFrame ? (
                    <img
                      data-testid="capture-preview"
                      src={captureFrame.dataUrl}
                      alt="Desktop preview"
                    />
                  ) : (
                    <div className="capture-empty">
                      <Icon name="camera" size={24} />
                      <span>Preview appears here when capture starts.</span>
                    </div>
                  )}
                </div>
                <div className="capture-meta">
                  <span data-testid="capture-status">
                    {captureFrame
                      ? `${captureFrame.sourceName} · ${captureFrame.width}×${captureFrame.height}`
                      : captureOn
                        ? 'Waiting for the first frame…'
                        : 'Off — starts when you run a task'}
                  </span>
                  {appMode === 'lab' ? (
                    <span className="capture-mode-label">
                      <span data-testid="capture-mode">{captureFrame?.mode ?? 'none'}</span> capture
                      path
                    </span>
                  ) : null}
                </div>
                {appMode === 'lab' ? (
                  <>
                    <div className="perception-meta" data-testid="perception-status">
                      {perception ? (
                        <>
                          <span>{perception.status}</span>
                          <span>{perception.backend}</span>
                          <span>{perception.platform}</span>
                          <span>{perception.fps.toFixed(1)} FPS</span>
                          <span>frame {Math.round(perception.frameAgeMs)} ms</span>
                          <span>{perception.droppedFrames} dropped</span>
                        </>
                      ) : (
                        <span>Perception idle</span>
                      )}
                    </div>
                    {perception?.notice ? (
                      <p className="field-note perception-notice" data-testid="perception-notice">
                        {perception.notice}
                      </p>
                    ) : null}
                  </>
                ) : null}
                <div className="row gap-sm">
                  <button
                    type="button"
                    className="button button-quiet flex-1"
                    data-testid="start-capture"
                    onClick={() => void startCapture()}
                    disabled={captureOn || running}
                  >
                    <Icon name="camera" size={16} />
                    Start capture
                  </button>
                  <button
                    type="button"
                    className="button button-quiet flex-1"
                    data-testid="stop-capture"
                    onClick={() => void stopCapture()}
                    disabled={!captureOn}
                  >
                    <Icon name="stop" size={13} />
                    Stop capture
                  </button>
                </div>
                <p className="field-note">
                  Frames stay local and are never written to disk.
                </p>
              </section>

              <section className="sidebar-group" aria-label="Scratch field">
                <div className="group-head">
                  <h3>Practice field</h3>
                  <span className="group-badge">safe target</span>
                </div>
                <label className="field">
                  <span>Lumen scratch field</span>
                  <textarea
                    ref={scratchRef}
                    data-testid="scratch"
                    value={scratch}
                    onChange={(event) => updateScratch(event.target.value)}
                    rows={4}
                    placeholder="Typed notes and tests land here."
                  />
                  <small>Lumen can safely type here. Try asking it to type into the scratch field.</small>
                </label>
                {appMode === 'lab' ? (
                  <>
                    <button
                      type="button"
                      className="button button-quiet full-width"
                      data-testid="driver-smoke"
                      onClick={() => void driverSmoke()}
                      disabled={running}
                    >
                      <Icon name="terminal" size={16} />
                      Driver smoke test
                    </button>
                    <p className="field-note">
                      Checks the action driver by typing into the scratch field.
                    </p>
                  </>
                ) : null}
              </section>

              <div className="sidebar-note">
                <Icon name="shield" size={16} />
                <p>
                  Stop or press Esc twice to halt. Send and delete actions wait for approval in
                  Drive mode. Keep password managers closed while capturing.
                </p>
              </div>
            </aside>

            <section className="session-workspace" aria-label="Plan and transcript">
              <header className="workspace-head">
                <div>
                  <h1>What should Lumen do?</h1>
                  <p className="workspace-lead">
                    Describe one task in plain language. Lumen looks at your screen, makes a
                    short plan, asks before risky actions, and verifies each step.
                  </p>
                  {appMode === 'lab' ? (
                    <p className="lab-mode-note" data-testid="lab-mode-note">
                      <Icon name="science" size={13} />
                      Lab mode — tests, raw observations, internal logs, and driver controls are
                      visible.
                    </p>
                  ) : null}
                </div>
                <div
                  className={`planner-chip ${plannerReady ? 'is-ready' : 'needs-setup'}`}
                  role="group"
                  aria-label="Selected planner"
                >
                  <span className="planner-chip-icon">
                    <Icon
                      name={
                        provider === 'scripted' ? 'terminal' : provider === 'custom' ? 'plug' : 'spark'
                      }
                      size={18}
                    />
                  </span>
                  <div>
                    <span className="planner-chip-label">
                      {plannerReady ? 'Planner ready' : 'Planner needs setup'}
                    </span>
                    <strong>{providerLabel}</strong>
                  </div>
                  <button
                    type="button"
                    className="button button-quiet button-small planner-chip-action"
                    onClick={() => openSettingsForKey(provider === 'custom' ? 'custom' : provider === 'opencode' ? 'opencode' : 'gemini')}
                    disabled={controlsBusy}
                  >
                    Change
                  </button>
                </div>
              </header>

              {needsPlannerSetup ? (
                <section className="setup-card" data-testid="setup-guide" aria-label="Quick setup">
                  <span className="setup-icon">
                    <Icon
                      name={
                        provider === 'gemini'
                          ? 'spark'
                          : provider === 'opencode'
                            ? 'terminal'
                            : 'plug'
                      }
                      size={20}
                    />
                  </span>
                  <div className="setup-copy">
                    <h2>
                      {provider === 'gemini'
                        ? 'Add a Gemini key to start'
                        : provider === 'opencode'
                          ? 'Add an OpenCode key to start'
                          : 'Add a custom provider to start'}
                    </h2>
                    <p>
                      {provider === 'gemini'
                        ? `Lumen needs a planner to turn your request into steps. Paste a Gemini API key in Settings${
                            appMode === 'lab' ? ' (or set GEMINI_API_KEY)' : ''
                          } — it stays on this computer.${
                            appMode === 'lab' ? ' Or try the offline demo first.' : ''
                          }`
                        : provider === 'opencode'
                          ? `Paste an OpenCode API key in Settings${
                              appMode === 'lab' ? ' (or set OPENCODE_API_KEY)' : ''
                            } to plan with OpenCode Console.${
                              appMode === 'lab' ? ' Or try the offline demo first.' : ''
                            }`
                          : `Add a compatible endpoint profile in Settings with its base URL, model, and key.${
                              appMode === 'lab' ? ' Or try the offline demo first.' : ''
                            }`}
                    </p>
                  </div>
                  <div className="setup-actions">
                    <button
                      type="button"
                      className="button primary"
                      data-testid="setup-open-settings"
                      onClick={() =>
                        openSettingsForKey(
                          provider === 'custom'
                            ? 'custom'
                            : provider === 'opencode'
                              ? 'opencode'
                              : 'gemini'
                        )
                      }
                    >
                      <Icon name="plug" size={16} />
                      {provider === 'gemini'
                        ? 'Add Gemini key'
                        : provider === 'opencode'
                          ? 'Add OpenCode key'
                          : 'Add custom provider'}
                    </button>
                    {appMode === 'lab' ? (
                      <button
                        type="button"
                        className="button button-quiet"
                        data-testid="setup-try-offline"
                        onClick={() => {
                          setProvider('scripted');
                          addLog('info', 'Offline demo mode selected.');
                        }}
                      >
                        <Icon name="terminal" size={16} />
                        Try offline demo
                      </button>
                    ) : null}
                  </div>
                </section>
              ) : null}

              <form
                className="composer"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runPlan();
                }}
              >
                <div className="composer-label-row">
                  <label className="composer-label" htmlFor="request-input">
                    Task
                  </label>
                  <span className="kbd-hint">
                    <kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>Enter</kbd> to run
                  </span>
                </div>
                <textarea
                  ref={requestInputRef}
                  id="request-input"
                  data-testid="request-input"
                  className="composer-input"
                  value={request}
                  onChange={(event) => setRequest(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      if (canRun && !missingRequest) void runPlan();
                    }
                  }}
                  rows={3}
                  placeholder='e.g. Click OK, or type "hello" into the scratch field'
                  disabled={running}
                />
                {!scriptedMode && !request.trim() && !running ? (
                  <div className="suggestion-row" aria-label="Example tasks">
                    <span className="suggestion-label">Try</span>
                    {TASK_SUGGESTIONS.map((suggestion) => (
                      <button
                        key={suggestion.id}
                        type="button"
                        className="suggestion-chip"
                        data-testid={`task-suggestion-${suggestion.id}`}
                        onClick={() => {
                          setRequest(suggestion.prompt);
                          requestInputRef.current?.focus();
                        }}
                      >
                        {suggestion.label}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="composer-helper">
                  <p>{requestHelper}</p>
                  {provider === 'gemini' && !apiKey.trim() ? (
                    <p className="helper-warn helper-action">
                      <span>
                        Gemini needs an API key{appMode === 'lab' ? ' (or GEMINI_API_KEY)' : ''}.
                      </span>
                      <button
                        type="button"
                        className="inline-action"
                        data-testid="composer-open-settings"
                        onClick={() => openSettingsForKey('gemini')}
                      >
                        Open Settings
                      </button>
                    </p>
                  ) : null}
                  {provider === 'opencode' && !opencodeApiKey.trim() ? (
                    <p className="helper-warn helper-action">
                      <span>
                        OpenCode needs an API key{appMode === 'lab' ? ' (or OPENCODE_API_KEY)' : ''}.
                      </span>
                      <button
                        type="button"
                        className="inline-action"
                        data-testid="composer-open-settings"
                        onClick={() => openSettingsForKey('opencode')}
                      >
                        Open Settings
                      </button>
                    </p>
                  ) : null}
                  {provider === 'custom' && !selectedCustomProfile ? (
                    <p className="helper-warn helper-action">
                      <span>Select or add a custom provider profile in Settings.</span>
                      <button
                        type="button"
                        className="inline-action"
                        data-testid="composer-open-settings"
                        onClick={() => openSettingsForKey('custom')}
                      >
                        Open Settings
                      </button>
                    </p>
                  ) : null}
                  {missingRequest ? (
                    <p className="helper-warn">Describe a task first, or pick an example.</p>
                  ) : null}
                </div>
                <div className="composer-actions">
                  <button
                    type="submit"
                    className="button primary button-large"
                    data-testid="plan-run"
                    disabled={!canRun || missingRequest}
                  >
                    <Icon name="play" size={17} />
                    {primaryActionLabel}
                  </button>
                  <button
                    type="button"
                    className={`button button-quiet voice-ptt ${voicePttHeld ? 'is-listening' : ''}`}
                    data-testid="push-to-talk"
                    onPointerDown={startPushToTalk}
                    onPointerUp={endPushToTalk}
                    onPointerLeave={endPushToTalk}
                    onPointerCancel={endPushToTalk}
                    onKeyDown={voicePttKeyDown}
                    onKeyUp={voicePttKeyUp}
                    onBlur={endPushToTalk}
                    onContextMenu={(event) => event.preventDefault()}
                    aria-pressed={voicePttHeld}
                    title="Hold to talk with Gemini Live"
                  >
                    <Icon name="mic" size={17} />
                    {voicePttHeld
                      ? voiceConnecting || !voiceActive
                        ? 'Connecting…'
                        : voiceMuted
                          ? 'Muted'
                          : 'Listening…'
                      : 'Hold to talk'}
                  </button>
                  <button
                    type="button"
                    className="button button-quiet"
                    data-testid="overlay-toggle"
                    onClick={() => void toggleOverlay()}
                  >
                    <Icon name={overlayOn ? 'eyeOff' : 'eye'} size={17} />
                    {overlayOn ? 'Hide overlay' : 'Show overlay'}
                  </button>
                </div>
              </form>

              <section className="voice-panel" aria-label="Voice steering" data-testid="voice-panel">
                <div className="voice-head">
                  <div className="voice-title">
                    <span className="voice-icon">
                      <Icon name="wave" size={18} />
                    </span>
                    <div>
                      <h2>Voice steering</h2>
                      <p>
                        Speak a request with Gemini Live. It follows the same plan and approval
                        flow.
                      </p>
                    </div>
                  </div>
                  <span
                    className={`voice-status voice-status-${voiceStatus}`}
                    data-testid="voice-status"
                    role="status"
                    aria-live="polite"
                  >
                    {VOICE_STATUS_LABELS[voiceStatus]}
                  </span>
                </div>
                <div className="voice-controls">
                  <button
                    type="button"
                    className="button button-quiet voice-toggle"
                    data-testid="voice-continuous"
                    aria-pressed={voiceContinuous}
                    onClick={toggleVoiceContinuous}
                  >
                    <Icon name="refresh" size={16} />
                    {voiceContinuous ? 'Continuous on' : 'Continuous off'}
                  </button>
                  <button
                    type="button"
                    className="button button-quiet voice-toggle"
                    data-testid="voice-mute"
                    aria-pressed={voiceMuted}
                    onClick={toggleVoiceMute}
                    disabled={!voiceActive}
                  >
                    <Icon name={voiceMuted ? 'micOff' : 'mic'} size={16} />
                    {voiceMuted ? 'Unmute' : 'Mute'}
                  </button>
                  <button
                    type="button"
                    className="button stop-button"
                    data-testid="voice-stop"
                    onClick={() => void stopVoice()}
                    disabled={!voiceActive && !voiceConnecting && !voiceError}
                  >
                    <Icon name="stop" size={15} />
                    Stop voice
                  </button>
                  <span className="voice-shortcut-note">
                    <Icon name="shield" size={13} />
                    Audio streams to Gemini Live only while active.
                  </span>
                </div>
                {voiceError ? (
                  <p className="voice-error" data-testid="voice-error" role="alert">
                    {voiceError}
                  </p>
                ) : null}
                {voiceActive ||
                voiceConnecting ||
                voiceUserTranscript ||
                voiceAssistantTranscript ||
                voiceError ? (
                  <div className="voice-transcripts">
                    <div className="voice-transcript" data-testid="voice-user-transcript">
                      <span className="voice-speaker">You</span>
                      <p>
                        {voiceUserTranscript ||
                          (voiceListening
                            ? 'Listening for your request…'
                            : 'No spoken request yet.')}
                      </p>
                    </div>
                    <div className="voice-transcript" data-testid="voice-assistant-transcript">
                      <span className="voice-speaker">Gemini Live</span>
                      <p>
                        {voiceAssistantTranscript ||
                          (voicePlaying
                            ? 'Gemini Live is speaking…'
                            : 'Live replies appear here.')}
                      </p>
                    </div>
                  </div>
                ) : null}
              </section>

              {scriptedMode && appMode === 'lab' ? (
                <section className="scenario-strip" aria-label="Scripted scenarios">
                  <div className="strip-head">
                    <div>
                      <h2>Scripted scenarios</h2>
                      <p>Deterministic plans for demos and offline tests. No network or API key.</p>
                    </div>
                    <span className="badge-soft">offline</span>
                  </div>
                  <div className="scenario-grid">
                    <button
                      type="button"
                      className="button button-quiet"
                      data-testid="show-me"
                      onClick={() => void runScenario('show-me')}
                      disabled={!canRun}
                    >
                      <Icon name="eye" size={16} />
                      Show me
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      data-testid="type-note"
                      onClick={() => void runScenario('type-note')}
                      disabled={!canRun}
                    >
                      <Icon name="edit" size={16} />
                      Type a note
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      data-testid="approval-demo"
                      onClick={() => void runScenario('approval')}
                      disabled={!canRun}
                    >
                      <Icon name="shield" size={16} />
                      Approval demo
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      data-testid="prompt-injection-demo"
                      onClick={() => void runScenario('prompt-injection')}
                      disabled={!canRun}
                    >
                      <Icon name="alert" size={16} />
                      Prompt-injection demo
                    </button>
                  </div>
                </section>
              ) : null}

              {appMode === 'lab' && observation && observationCounts ? (
                <section className="observation-panel" data-testid="observation">
                  <div className="observation-head">
                    <div>
                      <span className="section-label">Latest observation</span>
                      <h2>
                        {observation.activeWindow
                          ? truncate(observation.activeWindow.title, 64)
                          : 'No active window detected'}
                      </h2>
                      {observation.activeWindow ? (
                        <p>{observation.activeWindow.app}</p>
                      ) : null}
                    </div>
                    <div className="observation-chips">
                      <span
                        className={`chip ${
                          observation.accessibility === 'ready' ? 'chip-ok' : 'chip-warn'
                        }`}
                      >
                        Accessibility: {observation.accessibility}
                      </span>
                      <span
                        className={`chip ${observation.ocr === 'ready' ? 'chip-ok' : 'chip-warn'}`}
                      >
                        OCR: {observation.ocr}
                      </span>
                    </div>
                  </div>
                  <div className="observation-stats">
                    <span>
                      <strong>{observationCounts.accessibility}</strong> accessibility targets
                    </span>
                    <span>
                      <strong>{observationCounts.ocr}</strong> OCR targets
                    </span>
                    <span>
                      <strong>{observation.targets.length}</strong> total
                    </span>
                  </div>
                  {observation.targets.length > 0 ? (
                    <div className="observation-targets" data-testid="observation-targets">
                      {observation.targets
                        .slice(0, 8)
                        .map(
                          (target) =>
                            `${truncate(target.label, 40)} (${target.role}, ${sourceLabel(target.source)})`
                        )
                        .join(' · ')}
                      {observation.targets.length > 8 ? ' …' : ''}
                    </div>
                  ) : null}
                  {observation.notice ? (
                    <p className="observation-notice">{observation.notice}</p>
                  ) : null}
                </section>
              ) : null}

              {session.error ? (
                <div className="error-panel" data-testid="error" role="alert">
                  <span className="error-icon">
                    <Icon name="alert" size={20} />
                  </span>
                  <div>
                    <strong>{session.error}</strong>
                    <p>
                      {appMode === 'lab'
                        ? 'Check the transcript or settings, adjust the request, then press the main button to try again.'
                        : 'Check your settings or adjust the request, then try again.'}
                    </p>
                    {provider !== 'scripted' &&
                    /key|provider|profile|model|base url|settings/i.test(session.error) ? (
                      <div className="error-actions">
                        <button
                          type="button"
                          className="button button-quiet button-small"
                          data-testid="error-open-settings"
                          onClick={() =>
                            openSettingsForKey(
                              provider === 'custom'
                                ? 'custom'
                                : provider === 'opencode'
                                  ? 'opencode'
                                  : 'gemini'
                            )
                          }
                        >
                          <Icon name="sliders" size={14} />
                          Open Settings
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {shouldOfferDrive ? (
                <div className="next-step-banner" data-testid="drive-cta">
                  <span className="next-step-icon">
                    <Icon name="play" size={17} />
                  </span>
                  <div className="next-step-copy">
                    <strong>Plan ready — nothing was clicked yet.</strong>
                    <p>
                      {session.mode === 'read-only'
                        ? 'Read-only mode looked at your screen and made a plan.'
                        : 'Dry run checked the targets without sending any input.'}{' '}
                      Switch to Drive to let Lumen carry it out. Send and delete still ask first.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="button primary"
                    data-testid="run-in-drive"
                    onClick={runAgainInDrive}
                    disabled={!canRun}
                  >
                    <Icon name="play" size={15} />
                    Run in Drive
                  </button>
                </div>
              ) : null}

              <div className="workbench">
                <section className="plan-panel" aria-label="Plan" aria-busy={planLoading}>
                  <div className="panel-bar">
                    <div className="panel-title">
                      <Icon name="list" size={18} />
                      <h2>Plan</h2>
                    </div>
                    <span className="panel-meta">
                      {session.status === 'replanning'
                        ? 'Replanning…'
                        : session.plan
                          ? `${session.plan.steps.length} steps`
                          : 'Not planned yet'}
                    </span>
                  </div>

                  {session.status === 'replanning' ? (
                    <div className="plan-replanning" data-testid="replan-status" role="status">
                      <span className="spinner" aria-hidden="true" />
                      Replanning the remaining steps…
                    </div>
                  ) : null}

                  {session.plan ? (
                    <article className="plan-card" data-testid="plan">
                      <div className="plan-header">
                        <span className="plan-id">{session.plan.id}</span>
                        <h3>{session.plan.title}</h3>
                        <p>{session.plan.summary}</p>
                      </div>
                      {session.plan.warnings.length > 0 && (
                        <div className="plan-warnings" data-testid="plan-warning">
                          {session.plan.warnings.map((warning) => (
                            <div className="warning-line" key={warning}>
                              <Icon name="alert" size={15} />
                              <span>{warning}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <ol className="plan-steps">
                        {session.plan.steps.map((step, index) => {
                          const result = stepResults[step.id];
                          const active = index === session.stepIndex && isBusy(session.status);
                          return (
                            <li
                              key={step.id}
                              className={`plan-step ${active ? 'is-active' : ''} ${
                                result ? (result.ok && result.verified ? 'is-ok' : 'is-bad') : ''
                              }`}
                            >
                              <span className="step-index" aria-hidden="true">
                                {index + 1}
                              </span>
                              <div className="step-body">
                                <div className="step-head">
                                  <span className="step-kind">{step.kind}</span>
                                  <strong>{step.label}</strong>
                                  {requiresApproval(step) ? (
                                    <span className="badge-soft badge-approval">approval</span>
                                  ) : null}
                                </div>
                                {step.target ? (
                                  <div className="step-detail">
                                    Target: {describeTarget(step.target)}
                                  </div>
                                ) : null}
                                {step.verification ? (
                                  <div className="step-detail">
                                    Verify: {describeVerification(step.verification)}
                                  </div>
                                ) : null}
                                {result ? (
                                  <div
                                    className={`step-result ${
                                      result.ok && result.verified ? 'is-ok' : 'is-bad'
                                    }`}
                                  >
                                    {result.ok && result.verified
                                      ? 'Verified'
                                      : result.ok
                                        ? 'Unverified'
                                        : 'Failed'}
                                    {result.source ? ` · ${sourceLabel(result.source)}` : ''} —{' '}
                                    {result.detail}
                                  </div>
                                ) : null}
                              </div>
                            </li>
                          );
                        })}
                      </ol>
                    </article>
                  ) : session.error ? (
                    <div className="empty-state empty-state-compact">
                      <span className="empty-icon">
                        <Icon name="alert" size={20} />
                      </span>
                      <h3>No plan produced</h3>
                      <p>
                        The last request stopped before Lumen could return a plan. The message above
                        explains what to fix.
                      </p>
                    </div>
                  ) : planLoading ? (
                    <div className="plan-loading" role="status" aria-live="polite">
                      <span className="spinner" aria-hidden="true" />
                      <div>
                        <strong>
                          {session.status === 'planning'
                            ? `Planning with ${providerLabel}…`
                            : 'Observing the desktop…'}
                        </strong>
                        <p>
                          {session.status === 'planning'
                            ? appMode === 'lab'
                              ? 'Lumen is turning the observation into a short, verifiable plan.'
                              : 'Lumen is turning what is on screen into a short, verifiable plan.'
                            : appMode === 'lab'
                              ? 'Accessibility first, OCR fallback. No screenshot is uploaded.'
                              : 'No screenshot is uploaded — only visible controls and text.'}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="empty-state">
                      <span className="empty-icon">
                        <Icon name="spark" size={22} />
                      </span>
                      <h3>No plan yet</h3>
                      <p>
                        Describe a task above and press the main button, or pick an example. Lumen
                        will look at the desktop first and show exactly what it intends to do.
                      </p>
                      {scriptedMode ? (
                        <p className="empty-hint">
                          Scripted mode is active; try one of the demos above for an offline plan.
                        </p>
                      ) : null}
                    </div>
                  )}
                </section>

                <section
                  className="transcript-panel"
                  aria-label={appMode === 'lab' ? 'Transcript' : 'Activity'}
                >
                  <div className="panel-bar">
                    <div className="panel-title">
                      <Icon name={appMode === 'lab' ? 'terminal' : 'list'} size={18} />
                      <h2>{appMode === 'lab' ? 'Transcript' : 'Activity'}</h2>
                    </div>
                    <span className="panel-meta">{visibleLogs.length} events</span>
                  </div>
                  <div
                    className="log-list"
                    data-testid="action-log"
                    role="log"
                    aria-live="polite"
                  >
                    {visibleLogs.length === 0 ? (
                      <div className="empty-state empty-state-compact">
                        <span className="empty-icon">
                          <Icon name={appMode === 'lab' ? 'terminal' : 'list'} size={20} />
                        </span>
                        <h3>{appMode === 'lab' ? 'No events yet' : 'Nothing yet'}</h3>
                        <p>
                          {appMode === 'lab'
                            ? 'Session steps, approvals, and verification results will appear here as they happen.'
                            : 'Progress, approvals, and results will appear here as Lumen works.'}
                        </p>
                      </div>
                    ) : (
                      visibleLogs.map((entry) => (
                        <div key={entry.id} className={`log-entry log-${entry.level}`}>
                          <span className="log-time">{entry.time}</span>
                          <span className="log-level" aria-hidden="true">
                            <Icon
                              name={entry.level === 'info' ? 'check' : 'alert'}
                              size={13}
                            />
                          </span>
                          <span className="log-message">{entry.message}</span>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              </div>
            </section>
          </div>
        ) : view === 'settings' ? (
          <div
            id="view-panel-settings"
            role="tabpanel"
            aria-labelledby="view-tab-settings"
            className="settings-layout"
          >
            <header className="settings-head">
              <div>
                <h1>Set up Lumen</h1>
                <p className="workspace-lead">
                  Add a planner key and adjust how Lumen behaves. Everything stays on this
                  computer and is never logged.
                </p>
              </div>
              <div className="settings-status-group">
                <span className={`settings-loaded ${settingsLoaded ? 'is-ready' : ''}`}>
                  <Icon name={settingsLoaded ? 'check' : 'refresh'} size={14} />
                  {settingsLoaded ? 'Settings loaded' : 'Loading settings'}
                </span>
                <span
                  className={`settings-save-status ${
                    settingsSaveState === 'error'
                      ? 'is-error'
                      : settingsDirty
                        ? 'is-dirty'
                        : settingsSaveState === 'saved'
                          ? 'is-success'
                          : ''
                  }`}
                  data-testid="settings-save-status"
                  role="status"
                  aria-live="polite"
                >
                  {settingsSaveState === 'saving'
                    ? 'Saving settings…'
                    : settingsSaveState === 'error'
                      ? settingsSaveMessage || 'Could not save settings.'
                      : settingsDirty
                        ? 'Unsaved changes — click Save settings to apply.'
                        : settingsSaveState === 'saved'
                          ? settingsSaveMessage || 'Settings saved.'
                          : 'All changes saved.'}
                </span>
              </div>
            </header>

            <div className="settings-tabs" role="tablist" aria-label="Settings sections">
              <button
                ref={providersTabRef}
                type="button"
                role="tab"
                id="settings-tab-providers"
                aria-selected={settingsTab === 'providers'}
                aria-controls="settings-panel-providers"
                tabIndex={settingsTab === 'providers' ? 0 : -1}
                className={`settings-tab ${settingsTab === 'providers' ? 'is-active' : ''}`}
                data-testid="settings-tab-providers"
                onClick={() => setSettingsTab('providers')}
                onKeyDown={(event) => handleSettingsTabKeyDown(event, 'providers')}
              >
                <Icon name="plug" size={16} />
                Planners &amp; keys
              </button>
              <button
                ref={updatesTabRef}
                type="button"
                role="tab"
                id="settings-tab-updates"
                aria-selected={settingsTab === 'updates'}
                aria-controls="settings-panel-updates"
                tabIndex={settingsTab === 'updates' ? 0 : -1}
                className={`settings-tab ${settingsTab === 'updates' ? 'is-active' : ''}`}
                data-testid="settings-tab-updates"
                onClick={() => setSettingsTab('updates')}
                onKeyDown={(event) => handleSettingsTabKeyDown(event, 'updates')}
              >
                <Icon name="download" size={16} />
                Updates
              </button>
            </div>

            {settingsTab === 'providers' ? (
              <div
                id="settings-panel-providers"
                role="tabpanel"
                aria-labelledby="settings-tab-providers"
                className="settings-panel"
              >
                <section className="settings-section">
                  <div className="section-heading">
                    <span className="section-label">Built-in planners</span>
                    <h2>Gemini and OpenCode</h2>
                    <p>
                      Gemini 4 Neon is the default planner and only needs an API key. OpenCode
                      Console is an alternative. Choose the active planner in Session.
                    </p>
                  </div>
                  <div className="provider-grid">
                    <article className="settings-card provider-card">
                      <header className="card-heading">
                        <span className="card-icon">
                          <Icon name="spark" size={20} />
                        </span>
                        <div>
                          <h3>Gemini 4 Neon</h3>
                          <p>Default text-only planner. No OpenAI model or key.</p>
                        </div>
                        <span className={`badge ${apiKey.trim() ? 'badge-ok' : ''}`}>
                          {apiKey.trim() ? 'key saved' : 'needs key'}
                        </span>
                      </header>
                      <label className="field">
                        <span>Gemini API key</span>
                        <span className="secret-input">
                          <input
                            ref={geminiKeyRef}
                            type={showGeminiKey ? 'text' : 'password'}
                            data-testid="gemini-key"
                            value={apiKey}
                            onChange={(event) => setApiKey(event.target.value)}
                            placeholder="Paste your Gemini API key"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <button
                            type="button"
                            className="icon-button secret-toggle"
                            data-testid="gemini-key-toggle"
                            aria-label={showGeminiKey ? 'Hide Gemini API key' : 'Show Gemini API key'}
                            aria-pressed={showGeminiKey}
                            title={showGeminiKey ? 'Hide key' : 'Show key'}
                            onClick={() => setShowGeminiKey((value) => !value)}
                          >
                            <Icon name={showGeminiKey ? 'eyeOff' : 'eye'} size={16} />
                          </button>
                        </span>
                        <small>
                          Stored locally and never logged. GEMINI_API_KEY also works. Click Save
                          settings to keep changes.
                        </small>
                      </label>
                    </article>

                    <article className="settings-card provider-card">
                      <header className="card-heading">
                        <span className="card-icon">
                          <Icon name="terminal" size={20} />
                        </span>
                        <div>
                          <h3>OpenCode Console</h3>
                          <p>
                            Alternative planner. Default model {DEFAULT_OPENCODE_MODEL}{' '}
                            (non-OpenAI).
                          </p>
                        </div>
                        <span className={`badge ${opencodeApiKey.trim() ? 'badge-ok' : ''}`}>
                          {opencodeApiKey.trim() ? 'key saved' : 'needs key'}
                        </span>
                      </header>
                      <label className="field">
                        <span>OpenCode API key</span>
                        <span className="secret-input">
                          <input
                            ref={opencodeKeyRef}
                            type={showOpencodeKey ? 'text' : 'password'}
                            data-testid="opencode-key"
                            value={opencodeApiKey}
                            onChange={(event) => setOpencodeApiKey(event.target.value)}
                            placeholder="Paste your OpenCode API key"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <button
                            type="button"
                            className="icon-button secret-toggle"
                            data-testid="opencode-key-toggle"
                            aria-label={
                              showOpencodeKey ? 'Hide OpenCode API key' : 'Show OpenCode API key'
                            }
                            aria-pressed={showOpencodeKey}
                            title={showOpencodeKey ? 'Hide key' : 'Show key'}
                            onClick={() => setShowOpencodeKey((value) => !value)}
                          >
                            <Icon name={showOpencodeKey ? 'eyeOff' : 'eye'} size={16} />
                          </button>
                        </span>
                        <small>
                          Stored locally and never logged. Sent only as a Bearer token to OpenCode
                          Console.
                        </small>
                      </label>
                      <div className="form-grid two">
                        <label className="field">
                          <span>Model ID</span>
                          <input
                            type="text"
                            data-testid="opencode-model"
                            value={opencodeModel}
                            onChange={(event) => setOpencodeModel(event.target.value)}
                            placeholder={DEFAULT_OPENCODE_MODEL}
                            autoComplete="off"
                            spellCheck={false}
                          />
                        </label>
                        <div className="field field-action">
                          <span>Available models</span>
                          <button
                            type="button"
                            className="button button-quiet full-width"
                            data-testid="opencode-refresh-models"
                            onClick={() => void refreshOpenCodeModels()}
                            disabled={opencodeModelsLoading}
                          >
                            <Icon name="refresh" size={15} />
                            {opencodeModelsLoading ? 'Refreshing…' : 'Refresh models'}
                          </button>
                        </div>
                      </div>
                      {opencodeModels.length > 0 ? (
                        <label className="field">
                          <span>Loaded chat models</span>
                          <div className="select-wrap">
                            <select
                              data-testid="opencode-model-select"
                              aria-label="OpenCode model"
                              value={
                                opencodeModels.some((model) => model.id === opencodeModel)
                                  ? opencodeModel
                                  : ''
                              }
                              onChange={(event) => {
                                if (event.target.value) setOpencodeModel(event.target.value);
                              }}
                              disabled={controlsBusy}
                            >
                              <option value="">Choose a loaded model…</option>
                              {opencodeModels.map((model) => (
                                <option key={model.id} value={model.id}>
                                  {model.name && model.name !== model.id
                                    ? `${model.name} (${model.id})`
                                    : model.id}
                                  {model.ownedBy ? ` · ${model.ownedBy}` : ''}
                                </option>
                              ))}
                            </select>
                            <Icon name="chevronDown" size={14} className="select-caret" />
                          </div>
                        </label>
                      ) : null}
                      {opencodeModelsMessage ? (
                        <p className="notice notice-success" data-testid="opencode-models-message">
                          {opencodeModelsMessage}
                        </p>
                      ) : null}
                      {opencodeModelsError ? (
                        <p className="notice notice-danger" data-testid="opencode-models-error">
                          {opencodeModelsError}
                        </p>
                      ) : null}
                      <p className="field-note">
                        Default model: {DEFAULT_OPENCODE_MODEL}. Refresh to load the chat models
                        your OpenCode key can use.
                      </p>
                    </article>
                  </div>
                </section>

                <section className="settings-section">
                  <div className="section-heading section-heading-row">
                    <div>
                      <span className="section-label">Custom AI providers</span>
                      <h2>Bring your own endpoint</h2>
                      <p>
                        Connect any compatible endpoint. Keys and profiles stay local and are never
                        logged.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="button primary"
                      data-testid="custom-provider-add"
                      onClick={() => openCustomEditor(null)}
                      disabled={controlsBusy || customTestBusy}
                    >
                      <Icon name="plus" size={16} />
                      Add custom provider
                    </button>
                  </div>

                  <div className={`custom-layout ${customDraft ? 'is-editing' : ''}`}>
                    <div className="custom-list">
                      {customProviders.length === 0 ? (
                        <div className="empty-state" data-testid="custom-provider-empty">
                          <span className="empty-icon">
                            <Icon name="plug" size={22} />
                          </span>
                          <h3>No custom providers yet</h3>
                          <p>
                            Add a profile to route planning to your own compatible endpoint.
                          </p>
                        </div>
                      ) : (
                        <div className="custom-profile-grid" data-testid="custom-provider-list">
                          {customProviders.map((profile) => {
                            const active = profile.id === customProviderId;
                            const inUse = active && provider === 'custom';
                            return (
                              <article
                                className="custom-profile-card"
                                key={profile.id}
                                data-testid="custom-provider-row"
                                data-profile-id={profile.id}
                              >
                                <div className="custom-profile-head">
                                  <span className="profile-icon">
                                    <Icon name="plug" size={18} />
                                  </span>
                                  <div>
                                    <h3>{profile.name}</h3>
                                    <p>
                                      {profile.format === 'openai'
                                        ? 'OpenAI-style chat completions'
                                        : 'Gemini-style generateContent'}
                                      {' · '}
                                      {profile.model}
                                    </p>
                                  </div>
                                  {inUse ? (
                                    <span className="badge badge-ok">in use</span>
                                  ) : active ? (
                                    <span className="badge">selected</span>
                                  ) : null}
                                </div>
                                <div className="custom-profile-actions">
                                  <button
                                    type="button"
                                    className="button button-quiet button-small"
                                    data-testid="custom-provider-use"
                                    onClick={() => useCustomProfile(profile)}
                                    disabled={controlsBusy || inUse}
                                  >
                                    <Icon name={inUse ? 'check' : 'arrowRight'} size={14} />
                                    {inUse ? 'Selected' : 'Use'}
                                  </button>
                                  <button
                                    type="button"
                                    className="button button-quiet button-small"
                                    data-testid="custom-provider-edit"
                                    onClick={() => openCustomEditor(profile)}
                                    disabled={controlsBusy || customTestBusy}
                                  >
                                    <Icon name="edit" size={14} />
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    className="button button-quiet button-small"
                                    data-testid="custom-provider-delete"
                                    onClick={() => deleteCustomProfile(profile.id)}
                                    disabled={controlsBusy || customTestBusy}
                                  >
                                    <Icon name="trash" size={14} />
                                    Delete
                                  </button>
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {customDraft ? (
                      <aside
                        className="settings-card custom-editor"
                        data-testid="custom-provider-editor"
                        aria-label={
                          customDraft.id ? 'Edit custom provider' : 'New custom provider'
                        }
                      >
                        <div className="editor-head">
                          <div>
                            <span className="section-label">
                              {customDraft.id ? 'Edit profile' : 'New profile'}
                            </span>
                            <h3>{customDraft.id ? customDraft.name || 'Custom provider' : 'Custom provider'}</h3>
                          </div>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label="Close custom provider editor"
                            onClick={() => closeCustomEditor()}
                            disabled={customTestBusy}
                          >
                            <Icon name="x" size={18} />
                          </button>
                        </div>
                        <label className="field">
                          <span>Profile name</span>
                          <input
                            type="text"
                            data-testid="custom-provider-name"
                            value={customDraft.name}
                            onChange={(event) => patchCustomDraft({ name: event.target.value })}
                            placeholder="My planner"
                            autoComplete="off"
                            spellCheck={false}
                          />
                        </label>
                        <label className="field">
                          <span>Request format</span>
                          <div className="select-wrap">
                            <select
                              data-testid="custom-provider-format"
                              value={customDraft.format}
                              onChange={(event) =>
                                patchCustomDraft({
                                  format: event.target.value as CustomProviderFormat
                                })
                              }
                            >
                              <option value="openai">OpenAI-style chat completions</option>
                              <option value="gemini">Gemini-style generateContent</option>
                            </select>
                            <Icon name="chevronDown" size={14} className="select-caret" />
                          </div>
                          <small>
                            {customDraft.format === 'openai'
                              ? 'Sends a chat-completions request and reads choices[0].message.content.'
                              : 'Sends a generateContent request and reads candidates[0].content.parts.'}
                          </small>
                        </label>
                        <label className="field">
                          <span>Base URL</span>
                          <input
                            type="text"
                            data-testid="custom-provider-base-url"
                            value={customDraft.baseUrl}
                            onChange={(event) => patchCustomDraft({ baseUrl: event.target.value })}
                            placeholder={
                              customDraft.format === 'openai'
                                ? 'https://api.example.com/v1'
                                : 'https://generativelanguage.googleapis.com/v1beta'
                            }
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <small>
                            {customDraft.format === 'openai'
                              ? 'Usually the API root ending in /v1. You can also paste the full /chat/completions URL; Lumen uses it as-is instead of appending a second time.'
                              : 'Usually the API root ending in /v1beta. You can also paste the full :generateContent URL; Lumen uses it as-is instead of appending a second time.'}
                          </small>
                          {customEndpointPreview && customEndpointPreview.ok ? (
                            <span
                              className="endpoint-preview"
                              data-testid="custom-provider-endpoint-preview"
                            >
                              <span className="endpoint-preview-label">POST</span>
                              <code>{customEndpointPreview.endpoint}</code>
                              <small>
                                {customEndpointPreview.fullEndpoint
                                  ? 'Full endpoint detected — used exactly as entered.'
                                  : customDraft.format === 'openai'
                                    ? 'Lumen appends /chat/completions automatically.'
                                    : 'Lumen appends /models/<model>:generateContent automatically.'}
                              </small>
                            </span>
                          ) : customEndpointPreview &&
                            !customEndpointPreview.ok &&
                            customEndpointPreview.error ===
                              'Enter a model ID for the custom provider.' ? (
                            <span
                              className="endpoint-preview is-pending"
                              data-testid="custom-provider-endpoint-preview"
                            >
                              Add a model ID to preview the request URL.
                            </span>
                          ) : null}
                        </label>
                        <label className="field">
                          <span>Model ID</span>
                          <input
                            type="text"
                            data-testid="custom-provider-model"
                            value={customDraft.model}
                            onChange={(event) => patchCustomDraft({ model: event.target.value })}
                            placeholder="vendor/model-id"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <small>
                            Use the exact model ID from your provider&apos;s model list, for example
                            deepseek/deepseek-v4.1-flash.
                          </small>
                        </label>
                        <label className="field">
                          <span>API key</span>
                          <input
                            type="password"
                            data-testid="custom-provider-api-key"
                            value={customDraft.apiKey}
                            onChange={(event) =>
                              patchCustomDraft({ apiKey: event.target.value })
                            }
                            placeholder="Optional for keyless local endpoints"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <small>
                            {customDraft.format === 'openai'
                              ? 'Sent as Authorization: Bearer <key>. Leave blank for keyless endpoints or when a header below supplies it.'
                              : 'Sent as x-goog-api-key. Leave blank for keyless endpoints or when a header below supplies it.'}
                          </small>
                        </label>
                        <label className="field">
                          <span>Optional headers (one per line)</span>
                          <textarea
                            data-testid="custom-provider-headers"
                            value={customDraft.headersText}
                            onChange={(event) =>
                              patchCustomDraft({ headersText: event.target.value })
                            }
                            rows={3}
                            placeholder={'Header-Name: value\nX-Custom: example'}
                            spellCheck={false}
                          />
                          <small>
                            Written as name: value. Header names and values stay local and are never
                            logged.
                          </small>
                        </label>
                        {customFormError ? (
                          <p className="notice notice-danger" data-testid="custom-provider-form-error">
                            {customFormError}
                          </p>
                        ) : null}
                        {customTestResult ? (
                          <p
                            className={`notice ${
                              customTestResult.ok ? 'notice-success' : 'notice-danger'
                            }`}
                            data-testid="custom-provider-test-result"
                          >
                            <Icon name={customTestResult.ok ? 'check' : 'alert'} size={16} />
                            <span>{customTestResult.message}</span>
                          </p>
                        ) : null}
                        <p className="field-note editor-hint">
                          Save profile adds it to the list. Select Use on the profile card, then
                          Save settings (top bar) to keep it.
                        </p>
                        <div className="editor-actions">
                          <button
                            type="button"
                            className="button primary"
                            data-testid="custom-provider-save"
                            onClick={() => saveCustomProfile()}
                            disabled={controlsBusy || customTestBusy}
                          >
                            <Icon name="check" size={15} />
                            Save profile
                          </button>
                          <button
                            type="button"
                            className="button button-quiet"
                            data-testid="custom-provider-test"
                            onClick={() => void testCustomConnection()}
                            disabled={controlsBusy || customTestBusy}
                          >
                            <Icon name="refresh" size={15} />
                            {customTestBusy ? 'Testing connection…' : 'Test connection'}
                          </button>
                          <button
                            type="button"
                            className="button button-quiet"
                            data-testid="custom-provider-cancel"
                            onClick={() => closeCustomEditor()}
                            disabled={customTestBusy}
                          >
                            Cancel
                          </button>
                        </div>
                      </aside>
                    ) : null}
                  </div>
                </section>
              </div>
            ) : (
              <div
                id="settings-panel-updates"
                role="tabpanel"
                aria-labelledby="settings-tab-updates"
                className="settings-panel"
              >
                <section className="settings-section">
                  <div className="section-heading">
                    <span className="section-label">Updates</span>
                    <h2>Signed releases and channels</h2>
                    <p>
                      Signed stable and beta updates are checked while idle and pause during an
                      active session.
                    </p>
                  </div>
                  <div className="updates-layout">
                    <article
                      className={`settings-card update-card ${
                        updateState?.phase === 'error' ? 'is-error' : ''
                      }`}
                      data-testid="update-status"
                      aria-busy={updateBusy}
                    >
                      <div className="update-head">
                        <span className="card-icon">
                          <Icon name={updateIconName} size={20} />
                        </span>
                        <div>
                          <span className="section-label">Update status</span>
                          <strong className="update-phase">
                            {updateState ? phaseLabel(updateState.phase) : 'Idle'}
                          </strong>
                          <span className="update-version">
                            v{updateState?.currentVersion ?? '—'} ·{' '}
                            {updateChannelLabel(updateState?.channel ?? updateChannel)} channel
                          </span>
                        </div>
                      </div>
                      <p className="update-message" data-testid="update-message">
                        {updateState?.message ??
                          'Signed stable/beta updates are checked when idle and pause during an active session.'}
                      </p>
                      <div className="update-details">
                        {updateAvailableVersion ? (
                          <div className="update-detail">
                            Feed: {updateAvailableVersion}
                            {updateReleaseTag ? ` · ${updateReleaseTag}` : ''}
                            {typeof updateRolloutPercent === 'number'
                              ? ` · rollout ${updateRolloutPercent}% (bucket ${updateRolloutBucket ?? 0}%)`
                              : ''}
                          </div>
                        ) : null}
                        {updateArtifactName ? (
                          <div className="update-detail">
                            Artifact: {updateArtifactName}
                            {updateArtifactPath ? ` · ${updateArtifactPath}` : ''}
                          </div>
                        ) : null}
                        {updateLastUpdate ? (
                          <div className="update-detail">
                            Last update: {updateLastUpdate.version}
                            {updateLastUpdate.healthyAt
                              ? ' · health check passed'
                              : ' · awaiting post-update health check'}
                          </div>
                        ) : null}
                        {updateLastRollback ? (
                          <div className="update-detail">
                            Last rollback:{' '}
                            {`${updateLastRollback.from} → ${updateLastRollback.to} (${updateLastRollback.reason})`}
                          </div>
                        ) : null}
                      </div>
                      {sessionActive && canInstallUpdate ? (
                        <p className="notice notice-warning">
                          Update paused while a session is active.
                        </p>
                      ) : null}
                      {updateState && updateState.installSupported === false ? (
                        <p className="notice notice-info">
                          Non-AppImage build: the verified .deb is saved for your package manager.
                        </p>
                      ) : null}
                    </article>

                    <aside className="settings-card update-controls">
                      <header className="card-heading">
                        <span className="card-icon">
                          <Icon name="download" size={20} />
                        </span>
                        <div>
                          <h3>Channel &amp; install</h3>
                          <p>Choose a channel, then check, install, or roll back.</p>
                        </div>
                      </header>
                      <label className="field">
                        <span>Update channel</span>
                        <div className="select-wrap">
                          <select
                            data-testid="update-channel"
                            value={updateChannel}
                            onChange={(event) =>
                              setUpdateChannel(event.target.value as UpdateChannel)
                            }
                            disabled={controlsBusy}
                          >
                            <option value="stable">Stable</option>
                            <option value="beta">Beta</option>
                          </select>
                          <Icon name="chevronDown" size={14} className="select-caret" />
                        </div>
                        <small>
                          Stable ships normal releases; beta receives pre-releases. Save settings
                          to apply the channel.
                        </small>
                      </label>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          data-testid="auto-update"
                          checked={autoUpdate}
                          onChange={(event) => setAutoUpdate(event.target.checked)}
                        />
                        <span>Auto-update when idle</span>
                      </label>
                      <div className="row wrap update-actions">
                        <button
                          type="button"
                          className="button button-quiet"
                          data-testid="update-check"
                          onClick={() => void checkForUpdates()}
                          disabled={updateBusy}
                        >
                          <Icon name="refresh" size={15} />
                          Check for updates
                        </button>
                        <button
                          type="button"
                          className="button primary"
                          data-testid="update-install"
                          onClick={() => void installUpdate()}
                          disabled={!canInstallUpdate || updateBusy}
                        >
                          <Icon name="download" size={15} />
                          {installUpdateLabel}
                        </button>
                        {updateState?.requiresRestart ? (
                          <button
                            type="button"
                            className="button button-quiet"
                            data-testid="update-restart"
                            onClick={() => void restartForUpdate()}
                          >
                            <Icon name="refresh" size={15} />
                            Restart now
                          </button>
                        ) : null}
                        {updateState?.canRollback ? (
                          <button
                            type="button"
                            className="button button-quiet"
                            data-testid="update-rollback"
                            onClick={() => void rollbackUpdate()}
                            disabled={updateBusy}
                          >
                            <Icon name="shield" size={15} />
                            Roll back
                          </button>
                        ) : null}
                      </div>
                      <p className="field-note">
                        Updates verify SHA-256, SHA-512, and the Ed25519 artifact signature before
                        replacing an AppImage. Rollout is bucketed per install; updates never run
                        during an active session.
                      </p>
                    </aside>
                  </div>
                  <div className="updates-extras">
                    <WhatsNewSection state={updateState} testId="settings-whats-new" />
                    <UpdateHistorySection
                      state={updateState}
                      testId="settings-update-history"
                    />
                  </div>
                </section>
              </div>
            )}
          </div>
        ) : null}
        <RealTestsPanel
          provider={provider}
          apiKey={apiKey}
          opencodeApiKey={opencodeApiKey}
          opencodeModel={opencodeModel}
          customProviders={customProviders}
          customProviderId={customProviderId}
          settingsLoaded={settingsLoaded}
          settingsDirty={settingsDirty}
          sessionBusy={controlsBusy}
          hidden={appMode !== 'lab' || view !== 'tests'}
          onOpenSettings={openSettingsForKey}
        />
      </main>

      {appMode === 'product' && updatesCenterOpen ? (
        <div
          className="modal"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setUpdatesCenterOpen(false);
          }}
        >
          <div
            ref={updatesCenterRef}
            className="modal-card updates-center-card"
            role="dialog"
            aria-modal="true"
            aria-label="Updates center"
            data-testid="updates-center"
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setUpdatesCenterOpen(false);
              }
            }}
          >
            <UpdatesCenter
              state={updateState}
              busy={updateBusy}
              actionBusy={updateActionBusy}
              sessionActive={sessionActive}
              onCheck={() => void checkForUpdates()}
              onInstallAndRestart={() => void installAndRestartUpdate()}
              onRestart={() => void restartForUpdate()}
              onRollback={() => void rollbackUpdate()}
              onOpenSettings={openUpdatesSettings}
              onClose={() => setUpdatesCenterOpen(false)}
            />
          </div>
        </div>
      ) : null}

      {session.status === 'awaiting_approval' && session.plan && approvalStep && (
        <div className="modal" role="presentation">
          <div
            ref={approvalModalRef}
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Approval required"
            aria-describedby="approval-description"
            data-testid="approval-modal"
            tabIndex={-1}
          >
            <div className="modal-top">
              <span className="modal-icon">
                <Icon name="shield" size={22} />
              </span>
              <div>
                <span className="section-label">Approval required</span>
                <h2>{approvalStep.label}</h2>
              </div>
            </div>
            <p className="modal-summary">
              <span className="meta-chip">
                Action: <strong>{approvalStep.kind}</strong>
              </span>
              <span className="meta-chip">
                Risk: <strong>{approvalStep.risk ?? 'medium'}</strong>
              </span>
              <span className="meta-chip">
                Mode: <strong>{modeLabel(session.mode)}</strong>
              </span>
            </p>
            <div className="approval-target" data-testid="approval-target">
              {approvalStep.target ? (
                <>
                  <div>
                    <strong>Requested target:</strong> {describeTarget(approvalStep.target)}
                  </div>
                  <div>
                    <strong>Resolved target:</strong>{' '}
                    {approvalTarget
                      ? `${truncate(approvalTarget.label, 80)} (${roleLabel(approvalTarget.role)}, ${sourceLabel(
                          approvalTarget.source
                        )} · ${Math.round(approvalTarget.confidence * 100)}%) at ${
                          approvalTarget.bounds.x
                        },${approvalTarget.bounds.y} ${approvalTarget.bounds.width}×${
                          approvalTarget.bounds.height
                        }`
                      : isScratchTarget(approvalStep.target)
                        ? 'Lumen scratch field (focused when approved)'
                        : 'not resolved yet — Lumen tries again when you approve'}
                  </div>
                </>
              ) : (
                <div>
                  <strong>Target:</strong> none — Lumen will press{' '}
                  <kbd>{approvalStep.kind === 'delete' ? 'Delete' : 'Return'}</kbd> in the focused
                  app.
                </div>
              )}
              {approvalStep.verification ? (
                <div>
                  <strong>Verification:</strong> {describeVerification(approvalStep.verification)}
                </div>
              ) : null}
            </div>
            {session.plan.warnings.length > 0 && (
              <div className="modal-warnings">
                {session.plan.warnings.map((warning) => (
                  <div className="warning-line" key={warning}>
                    <Icon name="alert" size={15} />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
            )}
            <p className="modal-description" id="approval-description">
              Nothing runs until you approve. Lumen resolves the step again if needed, performs the
              action, then checks that it worked.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="button button-quiet"
                data-testid="stop-session-modal"
                onClick={stopSession}
              >
                <Icon name="stop" size={14} />
                Stop
              </button>
              <button
                type="button"
                className="button button-quiet"
                data-testid="deny"
                onClick={denyPlan}
              >
                <Icon name="x" size={15} />
                Don&apos;t run
              </button>
              <button
                type="button"
                className="button primary"
                data-testid="approve"
                onClick={() => void approvePlan()}
              >
                <Icon name="check" size={16} />
                Approve &amp; run
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
