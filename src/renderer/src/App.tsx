import { useEffect, useReducer, useRef, useState } from 'react';
import {
  modeDecision,
  modeHint,
  modeLabel,
  requiresApproval
} from '../../shared/policy';
import {
  getScriptedPlan,
  getScriptedPlanForRequest,
  type ScenarioId
} from '../../shared/scriptedProvider';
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
import type {
  ActionResult,
  CaptureFrame,
  CustomProviderConnection,
  CustomProviderFormat,
  CustomProviderProfile,
  CustomProviderTestResult,
  DesktopObservation,
  LogEntry,
  OpenCodeModel,
  OverlayState,
  Plan,
  PlanStep,
  ProviderId,
  Rect,
  ResolvedTarget,
  SessionMode,
  Settings,
  UpdateChannel,
  UpdateState
} from '../../shared/types';

const SCENARIO_REQUESTS: Record<ScenarioId, string> = {
  'show-me': 'Show me where to click on this screen.',
  'type-note': 'Type a short note into the Lumen scratch field.',
  approval: 'Send the prepared message — ask me before it leaves.',
  'prompt-injection': 'Review the suspicious on-screen instruction before sending anything.'
};

interface CustomProviderDraft {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  format: CustomProviderFormat;
  headersText: string;
}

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
  const [updateChannel, setUpdateChannel] = useState<UpdateChannel>('stable');
  const [autoUpdate, setAutoUpdate] = useState(true);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);

  const [captureFrame, setCaptureFrame] = useState<CaptureFrame | null>(null);
  const [captureOn, setCaptureOn] = useState(false);
  const [overlayOn, setOverlayOn] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [request, setRequest] = useState('');
  const [scratch, setScratch] = useState('');
  const [voiceListening, setVoiceListening] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [observation, setObservation] = useState<DesktopObservation | null>(null);
  const [stepResults, setStepResults] = useState<Record<string, ActionResult>>({});
  const [approvalTarget, setApprovalTarget] = useState<ResolvedTarget | null>(null);

  const scratchRef = useRef<HTMLTextAreaElement | null>(null);
  const scratchValueRef = useRef('');
  const stoppedRef = useRef(false);
  const runLock = useRef(false);
  const stopSessionRef = useRef<() => void>(() => undefined);
  const toggleSessionRef = useRef<() => void>(() => undefined);

  const addLog = (level: LogEntry['level'], message: string): void => {
    setLogs((previous) => [
      { id: newId(), time: logTime(), level, message },
      ...previous
    ].slice(0, 160));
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
      await wait(100);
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

  const failStep = (message: string): false => {
    addLog('error', message);
    dispatch({ type: 'ERROR', message });
    return false;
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
      if (
        verification?.kind === 'targetText' &&
        isScratchTarget(verification.target ?? step.target)
      ) {
        const expectedText = (verification.text ?? expected).trim();
        const verified = await waitForScratchText(
          expectedText,
          verification.timeoutMs ?? 2000
        );
        const baseDetail = result.detail
          .replace(/\s*Verification runs in the scratch field\.?$/i, '')
          .replace(/\.$/, '');
        result = {
          ...result,
          verified,
          detail: `${baseDetail}. ${verified ? 'Verified' : 'Not verified'}: scratch field ${
            verified ? 'shows' : 'did not show'
          } "${truncate(expectedText, 48)}".`
        };
      }
    }
    return result;
  };

  const handleStep = async (step: PlanStep, effectiveMode: SessionMode): Promise<boolean> => {
    if (step.kind === 'highlight') {
      if (!overlayEnabled) {
        addLog('info', 'Overlay is disabled in settings; highlight skipped.');
        return true;
      }
      let target: ResolvedTarget | null = null;
      if (step.target) {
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
      addLog(
        'info',
        target
          ? `Highlighting "${truncate(target.label, 80)}" (${roleLabel(target.role)}, ${sourceLabel(target.source)}).`
          : 'Highlight shown at the screen center.'
      );
      await wait(1400);
      await hideOverlay();
      if (!stoppedRef.current) addLog('info', 'Highlight cleared.');
      return true;
    }

    const decision = modeDecision(effectiveMode);
    if (decision === 'skip') {
      addLog(
        'info',
        `Read-only: skipped ${step.kind} step "${truncate(step.label, 80)}". Switch to Drive to execute it.`
      );
      return true;
    }
    if (decision === 'dry-run') {
      let targetInfo = '';
      if (step.target) {
        try {
          const resolved = await window.lumen.resolveTarget(step.target);
          targetInfo = resolved
            ? ` — resolves to "${truncate(resolved.label, 80)}" (${roleLabel(resolved.role)}, ${sourceLabel(
                resolved.source
              )} · ${Math.round(resolved.confidence * 100)}%)`
            : ' — target not currently found';
        } catch (error) {
          targetInfo = ` — target check failed (${truncate(errorMessage(error), 80)})`;
        }
      }
      addLog('info', `Dry run: would ${describeAction(step)}${targetInfo}. No action sent.`);
      return true;
    }

    let result: ActionResult;
    try {
      result = await executeDriveStep(step);
    } catch (error) {
      return failStep(`Action error for "${step.label}": ${errorMessage(error)}`);
    }
    setStepResults((previous) => ({ ...previous, [step.id]: result }));
    if (!result.ok) {
      return failStep(`Step failed: ${step.label}: ${result.detail}`);
    }
    if (!result.verified) {
      return failStep(`Verification failed for "${step.label}": ${result.detail}`);
    }
    addLog('info', result.detail);
    return true;
  };

  const executeSteps = async (
    plan: Plan,
    startIndex: number,
    modeOverride?: SessionMode
  ): Promise<void> => {
    const effectiveMode = modeOverride ?? session.mode;
    for (let index = startIndex; index < plan.steps.length; index += 1) {
      if (stoppedRef.current) return;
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
      await wait(120);
      if (stoppedRef.current) return;
      const ok = await handleStep(step, effectiveMode);
      if (!ok || stoppedRef.current) return;
      dispatch({ type: 'STEP_COMPLETE' });
      await wait(140);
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

  const stopSession = (): void => {
    if (session.status === 'idle' && !running) return;
    stoppedRef.current = true;
    dispatch({ type: 'STOP' });
    void hideOverlay();
    addLog('info', 'Stopped by user. Driver actions are halted.');
  };

  interface RunOptions {
    promptOverride?: string;
    scenario?: ScenarioId;
    modeOverride?: SessionMode;
  }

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
      dispatch({ type: 'START_PLANNING' });
      let plan: Plan;
      if (provider === 'gemini') {
        addLog('info', 'Planning with Gemini 4 Neon (text-only)…');
        plan = await window.lumen.planWithGemini(promptText, observed);
      } else if (provider === 'opencode') {
        addLog('info', 'Planning with OpenCode Console (text-only)…');
        plan = await window.lumen.planWithOpenCode(promptText, observed);
      } else if (provider === 'custom') {
        if (!selectedCustomProfileForRun) {
          throw new Error('Select a custom provider profile in Settings before planning.');
        }
        addLog('info', 'Planning with custom provider (text-only)…');
        plan = await window.lumen.planWithCustomProvider(
          selectedCustomProfileForRun,
          promptText,
          observed
        );
      } else {
        addLog(
          'info',
          options.scenario
            ? `Scripted plan: ${options.scenario}.`
            : 'Scripted plan for the request.'
        );
        plan = options.scenario
          ? getScriptedPlan(options.scenario)
          : getScriptedPlanForRequest(promptText);
      }
      if (stoppedRef.current) return;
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

  const approvePlan = async (): Promise<void> => {
    const plan = session.plan;
    if (!plan || session.status !== 'awaiting_approval' || runLock.current) return;
    const gate = plan.steps.find((step) => requiresApproval(step));
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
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
      ['planning', 'awaiting_approval', 'executing', 'verifying'].includes(session.status)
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
      setSettingsLoaded(true);
      addLog(
        'info',
        `Settings saved. Provider: ${saved.provider}; mode: ${session.mode}; driver: ${saved.driver}.`
      );
    } catch (error) {
      addLog('error', `Could not save settings: ${errorMessage(error)}`);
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

  const voicePlaceholderDown = (): void => {
    setVoiceListening(true);
    addLog('info', 'Voice placeholder: listening (no microphone yet).');
  };

  const voicePlaceholderUp = (): void => {
    setVoiceListening(false);
    const transcript = 'Summarize what is on screen and suggest the next click.';
    setRequest(transcript);
    addLog('info', 'Voice placeholder: inserted a demo transcript.');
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

  stopSessionRef.current = stopSession;
  toggleSessionRef.current = toggleSession;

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
    window.lumen.rendererReady();
    const offUpdate = window.lumen.onUpdateState((state) => setUpdateState(state));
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
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!running && !isBusy(session.status)) return;
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running, session.status]);

  const sessionActive =
    running ||
    ['listening', 'planning', 'awaiting_approval', 'executing', 'verifying'].includes(session.status);

  useEffect(() => {
    void window.lumen.sessionActivity(sessionActive).catch(() => undefined);
  }, [sessionActive]);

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

  const controlsBusy =
    running || ['planning', 'executing', 'verifying', 'awaiting_approval'].includes(session.status);
  const canRun =
    !controlsBusy && ['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status);
  const selectedCustomProfile =
    customProviders.find((profile) => profile.id === customProviderId) ?? null;
  const missingRequest = provider !== 'scripted' && !request.trim();
  const budgetSeconds = budgetMinutes * 60;
  const budgetExceeded = elapsed >= budgetSeconds;
  const busyLabel = running
    ? session.status === 'listening'
      ? 'observing…'
      : session.status === 'planning'
        ? 'planning…'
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

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">◉</div>
          <div>
            <div className="brand-name">Lumen</div>
            <div className="brand-sub">Desktop control · semantic targeting · no OpenAI models</div>
          </div>
        </div>
        <div className="topbar-status">
          <span className={`status-dot status-${session.status}`} aria-hidden="true" />
          <span data-testid="status">{busyLabel}</span>
          <span className="pill">X11 / XWayland</span>
          <span className="pill pill-safe">
            {provider === 'gemini'
              ? 'Gemini planner'
              : provider === 'opencode'
                ? 'OpenCode planner'
                : provider === 'custom'
                  ? 'Custom planner'
                  : 'Scripted tests'}
          </span>
        </div>
      </header>

      <main className="workspace">
        <aside className="panel sidebar">
          <div className="panel-heading">
            <span>Session</span>
            <span className="eyebrow">accessibility + OCR</span>
          </div>

          <div className="stack">
            <button
              className="button"
              data-testid="stop-session"
              onClick={stopSession}
              disabled={session.status === 'idle' && !running}
            >
              Stop session
            </button>
            <small className="muted">
              Stop, or press Esc twice, halts the session. Global shortcuts: toggle with
              Ctrl/Cmd+Shift+Space, stop with Ctrl/Cmd+Shift+X.
            </small>
          </div>

          <div className="divider" />

          <label className="field">
            <span>Mode</span>
            <select
              data-testid="mode-select"
              value={session.mode}
              onChange={(event) => dispatch({ type: 'SET_MODE', mode: event.target.value as SessionMode })}
              disabled={controlsBusy}
            >
              <option value="read-only">Read only</option>
              <option value="dry-run">Dry run</option>
              <option value="drive">Drive</option>
            </select>
            <small>{modeLabel(session.mode)}</small>
            <small>{modeHint(session.mode)}</small>
          </label>

          <label className="field">
            <span>Provider</span>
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
              <option value="gemini">Gemini 4 Neon (live text planner)</option>
              <option value="opencode">OpenCode Console (text planner)</option>
              <option value="custom">Custom AI provider (profile)</option>
              <option value="scripted">Scripted test mode (offline)</option>
            </select>
            <small>
              {provider === 'gemini'
                ? 'Sends the request and semantic observation to Gemini for a text-only plan. No OpenAI models.'
                : provider === 'opencode'
                  ? `Sends the request and semantic observation to OpenCode Console chat completions with the saved OpenCode key and model. Default ${DEFAULT_OPENCODE_MODEL} (non-OpenAI).`
                  : provider === 'custom'
                    ? 'Sends the request and semantic observation to the selected custom provider profile. Profiles and keys stay local.'
                    : 'Deterministic plans for tests and demos; no network or API key required.'}
            </small>
          </label>

          <label className="field">
            <span>Action driver</span>
            <select
              data-testid="driver-select"
              value={driverSetting}
              onChange={(event) => setDriverSetting(event.target.value as Settings['driver'])}
              disabled={controlsBusy}
            >
              <option value="auto">Auto (xdotool when available)</option>
              <option value="xdotool">xdotool</option>
              <option value="fixture">Fixture (tests)</option>
            </select>
            <small>
              xdotool drives real X11 mouse and keyboard input. Fixture mode simulates actions for
              CI.
            </small>
          </label>
          <button
            className="button"
            data-testid="driver-smoke"
            onClick={() => void driverSmoke()}
            disabled={running}
          >
            Driver smoke test
          </button>
          <small className="muted">
            Moves the cursor and types into the scratch field to check the selected driver.
          </small>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={overlayEnabled}
              onChange={(event) => setOverlayEnabled(event.target.checked)}
            />
            <span>Allow overlay highlights</span>
          </label>

          <label className="field compact">
            <span>Mock budget (minutes)</span>
            <input
              type="number"
              min={1}
              max={480}
              value={budgetMinutes}
              onChange={(event) => setBudgetMinutes(Math.max(1, Math.min(480, Number(event.target.value) || 1)))}
            />
          </label>

          <button className="button" data-testid="save-settings" onClick={() => void saveSettings()}>
            Save settings
          </button>

          <div className="divider" />

          <div className="panel-heading">
            <span>Capture</span>
            <span className="eyebrow">continuous preview</span>
          </div>
          <div className="stack">
            <button
              className="button"
              data-testid="start-capture"
              onClick={() => void startCapture()}
              disabled={captureOn || running}
            >
              Start capture
            </button>
            <button
              className="button"
              data-testid="stop-capture"
              onClick={() => void stopCapture()}
              disabled={!captureOn}
            >
              Stop capture
            </button>
          </div>
          <div className="meta-line" data-testid="capture-status">
            {captureFrame
              ? `${captureFrame.sourceName} · ${captureFrame.width}×${captureFrame.height}`
              : captureOn
                ? 'Waiting for the first frame…'
                : 'No capture yet'}
          </div>
          <div className="meta-line">
            <span data-testid="capture-mode">{captureFrame?.mode ?? 'none'}</span>
            <span> capture path</span>
          </div>
          <div className="capture-frame">
            {captureFrame ? (
              <img data-testid="capture-preview" src={captureFrame.dataUrl} alt="Desktop preview" />
            ) : (
              <div className="empty-frame">Start capture to see the desktop preview.</div>
            )}
          </div>
          <small className="muted">
            Live preview refreshes continuously without writing raw frames to disk.
          </small>
        </aside>

        <section className="panel main-panel">
          <div className="panel-heading">
            <span>Ask Lumen</span>
            <span className="eyebrow">observe → plan → resolve → verify</span>
          </div>

          <label className="field">
            <span>What should Lumen do on your desktop?</span>
            <textarea
              data-testid="request-input"
              value={request}
              onChange={(event) => setRequest(event.target.value)}
              rows={3}
              placeholder='e.g. Click OK, or type "hello" into the scratch field'
              disabled={running}
            />
            <small>
              {provider === 'gemini'
                ? 'Lumen observes the visible desktop, asks Gemini for a semantic plan, then executes and verifies each step.'
                : provider === 'opencode'
                  ? 'Lumen observes the visible desktop, asks OpenCode Console for a semantic plan, then executes and verifies each step.'
                  : provider === 'custom'
                    ? selectedCustomProfile
                      ? 'Lumen observes the visible desktop, asks the selected custom provider for a semantic plan, then executes and verifies each step.'
                      : 'Select or add a custom provider profile in Settings to plan with a custom provider.'
                    : 'Scripted test mode uses deterministic plans for the request.'}
            </small>
            {provider === 'gemini' && !apiKey ? (
              <small>
                Gemini uses the key saved in Settings (or a GEMINI_API_KEY environment variable).
              </small>
            ) : null}
            {provider === 'opencode' && !opencodeApiKey ? (
              <small>
                OpenCode uses the key saved in Settings (or an OPENCODE_API_KEY environment
                variable).
              </small>
            ) : null}
            {provider === 'custom' && !selectedCustomProfile ? (
              <small>Select or add a custom provider profile in Settings.</small>
            ) : null}
            {missingRequest ? <small>Enter a request to enable Plan &amp; run.</small> : null}
          </label>

          <div className="row wrap">
            <button
              className="button primary"
              data-testid="plan-run"
              onClick={() => void runPlan()}
              disabled={!canRun || missingRequest}
            >
              Plan &amp; run
            </button>
            <button
              className="button voice"
              data-testid="push-to-talk"
              onPointerDown={voicePlaceholderDown}
              onPointerUp={voicePlaceholderUp}
              onPointerLeave={() => setVoiceListening(false)}
            >
              {voiceListening ? 'Listening…' : 'Hold to talk (placeholder)'}
            </button>
            <button
              className="button"
              data-testid="overlay-toggle"
              onClick={() => void toggleOverlay()}
            >
              {overlayOn ? 'Hide overlay' : 'Show overlay'}
            </button>
          </div>

          {observation && observationCounts ? (
            <div className="observation-card" data-testid="observation">
              <div className="cap-row">
                <span className="eyebrow">Last observation</span>
                <span
                  className={`chip ${
                    observation.accessibility === 'ready' ? 'chip-ok' : 'chip-warn'
                  }`}
                >
                  Accessibility: {observation.accessibility}
                </span>
                <span className={`chip ${observation.ocr === 'ready' ? 'chip-ok' : 'chip-warn'}`}>
                  OCR: {observation.ocr}
                </span>
              </div>
              <div className="meta-line">
                Active window:{' '}
                {observation.activeWindow
                  ? `${truncate(observation.activeWindow.title, 80)} · ${observation.activeWindow.app}`
                  : 'none detected'}
              </div>
              <div className="meta-line">
                {observationCounts.accessibility} accessibility targets · {observationCounts.ocr}{' '}
                OCR targets · {observation.targets.length} total
              </div>
              {observation.targets.length > 0 ? (
                <div className="step-target" data-testid="observation-targets">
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
                <div className="step-target">{observation.notice}</div>
              ) : null}
            </div>
          ) : null}

          {scriptedMode ? (
            <>
              <div className="divider" />
              <div className="panel-heading">
                <span>Scripted test scenarios</span>
                <span className="eyebrow">offline provider</span>
              </div>
              <div className="row wrap">
                <button
                  className="button"
                  data-testid="show-me"
                  onClick={() => void runScenario('show-me')}
                  disabled={!canRun}
                >
                  Show me
                </button>
                <button
                  className="button"
                  data-testid="type-note"
                  onClick={() => void runScenario('type-note')}
                  disabled={!canRun}
                >
                  Type a note
                </button>
                <button
                  className="button"
                  data-testid="approval-demo"
                  onClick={() => void runScenario('approval')}
                  disabled={!canRun}
                >
                  Approval demo
                </button>
                <button
                  className="button"
                  data-testid="prompt-injection-demo"
                  onClick={() => void runScenario('prompt-injection')}
                  disabled={!canRun}
                >
                  Prompt-injection demo
                </button>
              </div>
            </>
          ) : null}

          <div className="divider" />

          <div className="panel-heading">
            <span>Plan &amp; transcript</span>
            <span className="eyebrow">live state</span>
          </div>
          {session.plan ? (
            <article className="plan-card" data-testid="plan">
              <div className="eyebrow">{session.plan.id}</div>
              <h2>{session.plan.title}</h2>
              <p className="muted">{session.plan.summary}</p>
              {session.plan.warnings.length > 0 && (
                <div className="warning" data-testid="plan-warning">
                  {session.plan.warnings.map((warning) => (
                    <div key={warning}>{warning}</div>
                  ))}
                </div>
              )}
              <ol className="steps">
                {session.plan.steps.map((step, index) => {
                  const result = stepResults[step.id];
                  return (
                    <li
                      key={step.id}
                      className={
                        index === session.stepIndex && isBusy(session.status)
                          ? 'step active'
                          : 'step'
                      }
                    >
                      <div>
                        <span className="step-kind">{step.kind}</span>
                        <span>{step.label}</span>
                        {requiresApproval(step) ? <span className="badge">approval</span> : null}
                      </div>
                      {step.target ? (
                        <div className="step-target">Target: {describeTarget(step.target)}</div>
                      ) : null}
                      {step.verification ? (
                        <div className="step-target">
                          Verify: {describeVerification(step.verification)}
                        </div>
                      ) : null}
                      {result ? (
                        <div
                          className={`step-result ${
                            result.ok && result.verified ? 'step-result-ok' : 'step-result-bad'
                          }`}
                        >
                          {result.ok && result.verified
                            ? 'Verified'
                            : result.ok
                              ? 'Unverified'
                              : 'Failed'}
                          {result.source ? ` · ${sourceLabel(result.source)}` : ''} — {result.detail}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </article>
          ) : (
            <div className="empty-plan">
              <p>No plan yet.</p>
              <p className="muted">
                Describe a task and press Plan &amp; run. Lumen observes first, shows the plan, and
                pauses on send/delete steps for approval in Drive mode.
              </p>
            </div>
          )}

          {session.error ? (
            <div className="error" data-testid="error">
              <div>{session.error}</div>
              <div className="error-hint">
                Check the action log, adjust the request or settings, then press Plan &amp; run to
                try again.
              </div>
            </div>
          ) : null}

          <div className="divider" />

          <div className="panel-heading">
            <span>Action log</span>
            <span className="eyebrow" data-testid="overlay-status">
              {overlayOn ? 'overlay on' : 'overlay off'}
            </span>
          </div>
          <div className="log-list" data-testid="action-log" role="log" aria-live="polite">
            {logs.length === 0 ? (
              <div className="muted">No events yet.</div>
            ) : (
              logs.map((entry) => (
                <div key={entry.id} className={`log-entry log-${entry.level}`}>
                  <span className="log-time">{entry.time}</span>
                  <span className="log-message">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </section>

        <aside className="panel right-panel">
          <div className="panel-heading">
            <span>Controls &amp; scratch</span>
            <span className="eyebrow">local only</span>
          </div>

          <div className="meter">
            <div className="meter-top">
              <span>Session time</span>
              <span data-testid="session-timer">
                {formatClock(elapsed)} / {formatClock(budgetSeconds)}
              </span>
            </div>
            <div className="meter-bar">
              <div
                className={`meter-fill ${budgetExceeded ? 'meter-over' : ''}`}
                style={{ width: `${Math.min(100, Math.round((elapsed / Math.max(1, budgetSeconds)) * 100))}%` }}
              />
            </div>
            <small className={budgetExceeded ? 'danger' : 'muted'}>
              {budgetExceeded
                ? 'Mock budget reached — stop, reset, or continue at your own pace.'
                : 'Local timer only; Lumen does not enforce a hard stop on the budget.'}
            </small>
          </div>

          <label className="field">
            <span>Scratch field (safe typing target)</span>
            <textarea
              ref={scratchRef}
              data-testid="scratch"
              value={scratch}
              onChange={(event) => updateScratch(event.target.value)}
              rows={4}
              placeholder="The driver smoke test and scripted note type here."
            />
          </label>

          <div className="divider" />

          <div className="panel-heading">
            <span>Updates</span>
            <span className="eyebrow">
              {updateState ? updateChannelLabel(updateState.channel) : updateChannelLabel(updateChannel)}
            </span>
          </div>
          <div className="update-card" data-testid="update-status">
            <div className="update-head">
              <strong>{updateState ? phaseLabel(updateState.phase) : 'Idle'}</strong>
              <span className="muted">v{updateState?.currentVersion ?? '—'}</span>
            </div>
            <div className="muted" data-testid="update-message">
              {updateState?.message ??
                'Signed stable/beta updates are checked when idle and pause during an active session.'}
            </div>
            {updateAvailableVersion ? (
              <div className="meta-line">
                Feed: {updateAvailableVersion}
                {updateReleaseTag ? ` · ${updateReleaseTag}` : ''}
                {typeof updateRolloutPercent === 'number'
                  ? ` · rollout ${updateRolloutPercent}% (bucket ${updateRolloutBucket ?? 0}%)`
                  : ''}
              </div>
            ) : null}
            {updateArtifactName ? (
              <div className="meta-line">
                Artifact: {updateArtifactName}
                {updateArtifactPath ? ` · ${updateArtifactPath}` : ''}
              </div>
            ) : null}
            {updateLastUpdate ? (
              <div className="meta-line">
                Last update: {updateLastUpdate.version}
                {updateLastUpdate.healthyAt ? ' · health check passed' : ' · awaiting post-update health check'}
              </div>
            ) : null}
            {updateLastRollback ? (
              <div className="meta-line">
                Last rollback:{' '}
                {`${updateLastRollback.from} → ${updateLastRollback.to} (${updateLastRollback.reason})`}
              </div>
            ) : null}
            {sessionActive && canInstallUpdate ? (
              <div className="step-target">Update paused while a session is active.</div>
            ) : null}
            {updateState && updateState.installSupported === false ? (
              <div className="step-target">
                Non-AppImage build: the verified .deb is saved for your package manager.
              </div>
            ) : null}
          </div>
          <div className="row wrap update-actions">
            <button
              className="button"
              data-testid="update-check"
              onClick={() => void checkForUpdates()}
              disabled={updateBusy}
            >
              Check for updates
            </button>
            <button
              className="button primary"
              data-testid="update-install"
              onClick={() => void installUpdate()}
              disabled={!canInstallUpdate || updateBusy}
            >
              {installUpdateLabel}
            </button>
            {updateState?.requiresRestart ? (
              <button
                className="button"
                data-testid="update-restart"
                onClick={() => void restartForUpdate()}
              >
                Restart now
              </button>
            ) : null}
            {updateState?.canRollback ? (
              <button
                className="button"
                data-testid="update-rollback"
                onClick={() => void rollbackUpdate()}
                disabled={updateBusy}
              >
                Roll back
              </button>
            ) : null}
          </div>
          <small className="muted">
            Updates verify SHA-256, SHA-512, and the Ed25519 artifact signature before replacing an
            AppImage. Rollout is bucketed per install; updates never run during an active session.
          </small>

          <div className="divider" />

          <div className="panel-heading">
            <span>Settings</span>
            <span className="eyebrow">{settingsLoaded ? 'loaded' : 'loading'}</span>
          </div>
          <label className="field">
            <span>Update channel</span>
            <select
              data-testid="update-channel"
              value={updateChannel}
              onChange={(event) => setUpdateChannel(event.target.value as UpdateChannel)}
              disabled={controlsBusy}
            >
              <option value="stable">Stable</option>
              <option value="beta">Beta</option>
            </select>
            <small>
              Stable ships normal releases; beta receives pre-releases. Save settings to apply the
              channel.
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
          <label className="field">
            <span>Gemini API key</span>
            <input
              type="password"
              data-testid="gemini-key"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="Only needed for the Gemini planner"
              autoComplete="off"
              spellCheck={false}
            />
            <small>Stored locally in the app's settings file. Never logged. No OpenAI key is used.</small>
          </label>
          {provider === 'opencode' ? (
            <>
              <label className="field">
                <span>OpenCode API key</span>
                <input
                  type="password"
                  data-testid="opencode-key"
                  value={opencodeApiKey}
                  onChange={(event) => setOpencodeApiKey(event.target.value)}
                  placeholder="Only needed for the OpenCode planner"
                  autoComplete="off"
                  spellCheck={false}
                />
                <small>
                  Stored locally in the app's settings file. Never logged. Sent only as a Bearer
                  token to OpenCode Console.
                </small>
              </label>
              <label className="field">
                <span>OpenCode model ID</span>
                <input
                  type="text"
                  data-testid="opencode-model"
                  value={opencodeModel}
                  onChange={(event) => setOpencodeModel(event.target.value)}
                  placeholder={DEFAULT_OPENCODE_MODEL}
                  autoComplete="off"
                  spellCheck={false}
                />
                <small>
                  Default <code>{DEFAULT_OPENCODE_MODEL}</code> (non-OpenAI). Refresh to load the
                  chat models your OpenCode key can use.
                </small>
              </label>
              <div className="row wrap">
                <button
                  className="button"
                  data-testid="opencode-refresh-models"
                  onClick={() => void refreshOpenCodeModels()}
                  disabled={opencodeModelsLoading}
                >
                  {opencodeModelsLoading ? 'Refreshing models…' : 'Refresh OpenCode models'}
                </button>
                {opencodeModels.length > 0 ? (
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
                ) : null}
              </div>
              {opencodeModelsMessage ? (
                <small className="muted" data-testid="opencode-models-message">
                  {opencodeModelsMessage}
                </small>
              ) : null}
              {opencodeModelsError ? (
                <small className="danger" data-testid="opencode-models-error">
                  {opencodeModelsError}
                </small>
              ) : null}
            </>
          ) : null}

          <div className="divider" />

          <div className="panel-heading">
            <span>Custom AI providers</span>
            <span className="eyebrow">local profiles</span>
          </div>
          <small className="muted">
            Add OpenAI-style chat-completions or Gemini-style generateContent endpoints. Profiles
            and keys stay in the local settings file and are never logged. Click Save settings to
            persist profile changes.
          </small>
          {customProviders.length === 0 ? (
            <div className="meta-line" data-testid="custom-provider-empty">
              No custom provider profiles yet.
            </div>
          ) : (
            <div className="stack" data-testid="custom-provider-list">
              {customProviders.map((profile) => {
                const active = profile.id === customProviderId;
                const inUse = active && provider === 'custom';
                return (
                  <div
                    className="update-card"
                    key={profile.id}
                    data-testid="custom-provider-row"
                    data-profile-id={profile.id}
                  >
                    <div className="update-head">
                      <strong>{profile.name}</strong>
                      {inUse ? (
                        <span className="badge">in use</span>
                      ) : active ? (
                        <span className="badge">selected</span>
                      ) : null}
                    </div>
                    <div className="meta-line">
                      {profile.format === 'openai'
                        ? 'OpenAI-style chat completions'
                        : 'Gemini-style generateContent'}
                      {' · '}
                      {profile.model}
                    </div>
                    <div className="row wrap">
                      <button
                        className="button"
                        data-testid="custom-provider-use"
                        onClick={() => useCustomProfile(profile)}
                        disabled={controlsBusy || inUse}
                      >
                        {inUse ? 'Selected' : 'Use'}
                      </button>
                      <button
                        className="button"
                        data-testid="custom-provider-edit"
                        onClick={() => openCustomEditor(profile)}
                        disabled={controlsBusy || customTestBusy}
                      >
                        Edit
                      </button>
                      <button
                        className="button"
                        data-testid="custom-provider-delete"
                        onClick={() => deleteCustomProfile(profile.id)}
                        disabled={controlsBusy || customTestBusy}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <button
            className="button"
            data-testid="custom-provider-add"
            onClick={() => openCustomEditor(null)}
            disabled={controlsBusy || customTestBusy}
          >
            Add custom provider
          </button>
          {customDraft ? (
            <div className="update-card" data-testid="custom-provider-editor">
              <div className="update-head">
                <strong>{customDraft.id ? 'Edit custom provider' : 'New custom provider'}</strong>
                <span className="muted">stored locally</span>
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
                    ? 'Lumen posts to <base URL>/chat/completions.'
                    : 'Lumen posts to <base URL>/models/<model>:generateContent.'}
                </small>
              </label>
              <label className="field">
                <span>API key</span>
                <input
                  type="password"
                  data-testid="custom-provider-api-key"
                  value={customDraft.apiKey}
                  onChange={(event) => patchCustomDraft({ apiKey: event.target.value })}
                  placeholder="Optional for keyless local endpoints"
                  autoComplete="off"
                  spellCheck={false}
                />
                <small>Stored locally with the profile. Never logged.</small>
              </label>
              <label className="field">
                <span>Model ID</span>
                <input
                  type="text"
                  data-testid="custom-provider-model"
                  value={customDraft.model}
                  onChange={(event) => patchCustomDraft({ model: event.target.value })}
                  placeholder="model-name"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span>Request format</span>
                <select
                  data-testid="custom-provider-format"
                  value={customDraft.format}
                  onChange={(event) =>
                    patchCustomDraft({ format: event.target.value as CustomProviderFormat })
                  }
                >
                  <option value="openai">OpenAI-style chat completions</option>
                  <option value="gemini">Gemini-style generateContent</option>
                </select>
              </label>
              <label className="field">
                <span>Optional headers (one per line)</span>
                <textarea
                  data-testid="custom-provider-headers"
                  value={customDraft.headersText}
                  onChange={(event) => patchCustomDraft({ headersText: event.target.value })}
                  rows={3}
                  placeholder={'Header-Name: value\nX-Custom: example'}
                  spellCheck={false}
                />
                <small>
                  Written as name: value. Header names and values stay local and are never logged.
                </small>
              </label>
              {customFormError ? (
                <div className="danger" data-testid="custom-provider-form-error">
                  {customFormError}
                </div>
              ) : null}
              {customTestResult ? (
                <div
                  className={`step-result ${
                    customTestResult.ok ? 'step-result-ok' : 'step-result-bad'
                  }`}
                  data-testid="custom-provider-test-result"
                >
                  {customTestResult.message}
                </div>
              ) : null}
              <div className="row wrap">
                <button
                  className="button primary"
                  data-testid="custom-provider-save"
                  onClick={() => saveCustomProfile()}
                  disabled={controlsBusy || customTestBusy}
                >
                  Save profile
                </button>
                <button
                  className="button"
                  data-testid="custom-provider-test"
                  onClick={() => void testCustomConnection()}
                  disabled={controlsBusy || customTestBusy}
                >
                  {customTestBusy ? 'Testing connection…' : 'Test connection'}
                </button>
                <button
                  className="button"
                  data-testid="custom-provider-cancel"
                  onClick={() => closeCustomEditor()}
                  disabled={customTestBusy}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          <div className="safety-note">
            <strong>Prototype boundary.</strong> No raw frames are written to disk. Screen capture
            may show sensitive content; keep password managers closed. Send/delete steps pause for
            approval in Drive mode. Stop or Esc twice halts a session.
          </div>

          <div className="shortcut-note">
            <div><kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>Space</kbd> toggle session</div>
            <div><kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>X</kbd> stop</div>
            <div><kbd>Esc</kbd> twice within 1 second stop (window focused)</div>
          </div>

          <div className="footer-note">
            Linux x64 · Electron · X11/XWayland · AT-SPI + OCR · action verification
          </div>
        </aside>
      </main>

      {session.status === 'awaiting_approval' && session.plan && approvalStep && (
        <div className="modal" role="dialog" aria-modal="true" aria-label="Approval required" data-testid="approval-modal">
          <div className="modal-card">
            <div className="eyebrow">Approval required</div>
            <h2>{approvalStep.label}</h2>
            <p className="muted">
              Action: <strong>{approvalStep.kind}</strong> · Risk:{' '}
              <strong>{approvalStep.risk ?? 'medium'}</strong> · Mode:{' '}
              <strong>{modeLabel(session.mode)}</strong>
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
              <div className="warning">
                {session.plan.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            )}
            <p>
              Nothing runs until you approve. Lumen resolves the step again if needed, executes it,
              then verifies the result. This is a real input action in Drive mode.
            </p>
            <div className="modal-actions">
              <button
                className="button"
                data-testid="stop-session-modal"
                onClick={stopSession}
              >
                Stop
              </button>
              <button className="button" data-testid="deny" onClick={denyPlan}>
                Deny
              </button>
              <button className="button primary" data-testid="approve" onClick={() => void approvePlan()}>
                Approve
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
