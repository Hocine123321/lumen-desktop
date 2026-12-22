import { useEffect, useReducer, useRef, useState } from 'react';
import {
  modeDecision,
  modeHint,
  modeLabel,
  requiresApproval
} from '../../shared/policy';
import { getScriptedPlan, SCENARIOS, type ScenarioId } from '../../shared/scriptedProvider';
import {
  createInitialSession,
  isBusy,
  planNeedsApproval,
  sessionReducer
} from '../../shared/stateMachine';
import type {
  CaptureFrame,
  LogEntry,
  OverlayState,
  Plan,
  PlanStep,
  ProviderId,
  SessionMode,
  Settings
} from '../../shared/types';

const SCENARIO_REQUESTS: Record<ScenarioId, string> = {
  'show-me': 'Show me where to click on this screen.',
  'type-note': 'Type a short note into the Lumen scratch field.',
  approval: 'Send the prepared message — ask me before it leaves.',
  'prompt-injection': 'Review the suspicious on-screen instruction before sending anything.'
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function overlayLabelFor(step: PlanStep): string {
  if (step.kind === 'highlight') return step.label;
  return `Lumen · ${step.label}`;
}

export default function App() {
  const [session, dispatch] = useReducer(sessionReducer, createInitialSession('read-only'));
  const [provider, setProvider] = useState<ProviderId>('scripted');
  const [driverSetting, setDriverSetting] = useState<Settings['driver']>('auto');
  const [apiKey, setApiKey] = useState('');
  const [overlayEnabled, setOverlayEnabled] = useState(true);
  const [budgetMinutes, setBudgetMinutes] = useState(20);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  const [captureFrame, setCaptureFrame] = useState<CaptureFrame | null>(null);
  const [captureOn, setCaptureOn] = useState(false);
  const [overlayOn, setOverlayOn] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [request, setRequest] = useState('Change the chart to a bar chart and move the legend below it.');
  const [scratch, setScratch] = useState('');
  const [voiceListening, setVoiceListening] = useState(false);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const scratchRef = useRef<HTMLTextAreaElement | null>(null);
  const stoppedRef = useRef(false);
  const runLock = useRef(false);
  const startSessionRef = useRef<() => void>(() => undefined);
  const stopSessionRef = useRef<() => void>(() => undefined);
  const toggleSessionRef = useRef<() => void>(() => undefined);

  const addLog = (level: LogEntry['level'], message: string): void => {
    setLogs((previous) => [
      { id: newId(), time: logTime(), level, message },
      ...previous
    ].slice(0, 120));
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

  const handleStep = async (step: PlanStep, modeOverride?: SessionMode): Promise<void> => {
    if (step.kind === 'highlight') {
      if (!overlayEnabled) {
        addLog('info', 'Overlay is disabled in settings; highlight skipped.');
        return;
      }
      const rect = {
        x: Math.round(window.screen.width * 0.3),
        y: Math.round(window.screen.height * 0.28),
        width: Math.round(window.screen.width * 0.4),
        height: Math.round(window.screen.height * 0.2)
      };
      await showOverlay({ visible: true, rect, label: overlayLabelFor(step) });
      addLog('info', 'Overlay highlight shown.');
      await wait(1400);
      await hideOverlay();
      addLog('info', 'Highlight cleared.');
      return;
    }

    if (step.kind === 'type') {
      const effectiveMode = modeOverride ?? session.mode;
      const decision = modeDecision(effectiveMode);
      if (decision === 'skip') {
        addLog('info', 'Read-only: skipped the typing action. Switch to Drive to type.');
        return;
      }
      if (decision === 'dry-run') {
        addLog('info', `Dry run: would type "${step.text ?? ''}" into ${step.target ?? 'the focused app'}.`);
        return;
      }
      addLog('info', `Driver: type "${step.text ?? ''}"`);
      try {
        const result = await window.lumen.driverRun({
          type: 'type',
          text: step.text ?? '',
          focusScratch: step.target === 'scratch'
        });
        addLog(result.ok ? 'info' : 'error', result.detail);
        if (result.ok && result.driver === 'fixture' && step.target === 'scratch') {
          const text = step.text ?? '';
          setScratch((previous) => (previous ? `${previous} ${text}` : text));
          addLog('info', 'Fixture driver simulated typing in the scratch field.');
        }
      } catch (error) {
        addLog('error', `Driver error: ${errorMessage(error)}`);
      }
      return;
    }

    if (step.kind === 'send') {
      addLog('info', `Approved mock send to ${step.target ?? 'the target'} — nothing left the app.`);
      await wait(500);
      return;
    }

    await wait(500);
  };

  const executeSteps = async (
    plan: Plan,
    startIndex: number,
    modeOverride?: SessionMode
  ): Promise<void> => {
    for (let index = startIndex; index < plan.steps.length; index += 1) {
      if (stoppedRef.current) return;
      const step = plan.steps[index];
      addLog('info', `Step ${index + 1}/${plan.steps.length}: ${step.label}`);
      await wait(200);
      if (stoppedRef.current) return;
      await handleStep(step, modeOverride);
      if (stoppedRef.current) return;
      dispatch({ type: 'STEP_COMPLETE' });
      await wait(220);
    }
    if (stoppedRef.current) return;
    dispatch({ type: 'VERIFY_COMPLETE' });
    addLog('info', 'Session complete — plan verified (mock).');
    await hideOverlay();
  };

  const stopSession = (): void => {
    stoppedRef.current = true;
    dispatch({ type: 'STOP' });
    void hideOverlay();
    addLog('info', 'Stopped by user. Driver actions are halted.');
  };

  const startSession = async (): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'done', 'stopped', 'error'].includes(session.status)) return;
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
    setElapsed(0);
    try {
      await ensureCapture();
      dispatch({ type: 'START_LISTENING' });
      addLog('info', 'Listening for a request. Choose a scenario or plan the request.');
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const toggleSession = (): void => {
    if (running || ['listening', 'planning', 'awaiting_approval', 'executing', 'verifying'].includes(session.status)) {
      stopSession();
    } else {
      void startSession();
    }
  };

  const runScenario = async (
    scenario: ScenarioId,
    modeOverride?: SessionMode,
    promptOverride?: string
  ): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status)) return;
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
    try {
      if (session.status !== 'listening') dispatch({ type: 'START_LISTENING' });
      setElapsed(0);
      await ensureCapture();
      const meta = SCENARIOS.find((item) => item.id === scenario);
      addLog('info', `Scenario: ${meta?.label ?? scenario}`);
      let plan: Plan;
      if (provider === 'gemini') {
        const prompt = promptOverride ?? SCENARIO_REQUESTS[scenario];
        setRequest(prompt);
        addLog('info', 'Requesting a text plan from Gemini 4 Neon...');
        plan = await window.lumen.planWithGemini(prompt);
      } else {
        plan = getScriptedPlan(scenario);
      }
      await wait(100);
      stoppedRef.current = false;
      dispatch({ type: 'PLAN_RECEIVED', plan });
      addLog('info', `Plan: ${plan.title}`);
      plan.warnings.forEach((warning) => addLog('warn', warning));
      if (planNeedsApproval(plan)) {
        addLog('warn', 'Approval required before execution.');
        return;
      }
      await executeSteps(plan, 0, modeOverride);
    } catch (error) {
      const message = errorMessage(error);
      addLog('error', message);
      dispatch({ type: 'ERROR', message });
    } finally {
      runLock.current = false;
      setRunning(false);
    }
  };

  const runTypeDemo = async (): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status)) return;
    dispatch({ type: 'SET_MODE', mode: 'drive' });
    addLog('info', 'Drive mode selected for the Type a note demo.');
    await runScenario('type-note', 'drive');
  };

  const runCustomPlan = async (): Promise<void> => {
    if (runLock.current) return;
    if (!['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status)) return;
    if (provider !== 'gemini') {
      addLog('info', 'Scripted provider ignores free text; using the Show me plan.');
      await runScenario('show-me');
      return;
    }
    await runScenario('show-me', undefined, request);
  };

  const approvePlan = async (): Promise<void> => {
    const plan = session.plan;
    if (!plan || session.status !== 'awaiting_approval' || runLock.current) return;
    const approvalIndex = plan.steps.findIndex(requiresApproval);
    runLock.current = true;
    setRunning(true);
    stoppedRef.current = false;
    try {
      dispatch({ type: 'APPROVE' });
      addLog('info', `Approved: ${plan.steps[Math.max(0, approvalIndex)]?.label ?? 'plan'}`);
      await executeSteps(plan, Math.max(0, approvalIndex));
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
      addLog('info', 'Driver smoke test: moving the cursor and typing into the scratch field...');
      const result = await window.lumen.driverSmoke();
      addLog(result.ok ? 'info' : 'error', result.detail);
      if (result.ok && result.driver === 'fixture') {
        const text = 'Lumen driver test';
        setScratch((previous) => (previous ? `${previous} ${text}` : text));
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
    const rect = {
      x: Math.round(window.screen.width * 0.3),
      y: Math.round(window.screen.height * 0.28),
      width: Math.round(window.screen.width * 0.4),
      height: Math.round(window.screen.height * 0.2)
    };
    await showOverlay(
      next
        ? { visible: true, rect, label: 'Lumen is watching (click-through overlay)' }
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
      geminiApiKey: apiKey
    };
    try {
      await window.lumen.saveSettings(next);
      setSettingsLoaded(true);
      addLog('info', `Settings saved. Provider: ${provider}; mode: ${session.mode}; driver: ${driverSetting}.`);
    } catch (error) {
      addLog('error', `Could not save settings: ${errorMessage(error)}`);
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
    addLog('info', 'Voice placeholder: inserted a demo transcript. Real voice comes after the prototype.');
  };

  startSessionRef.current = () => void startSession();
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
        setOverlayEnabled(stored.overlayEnabled);
        setBudgetMinutes(stored.budgetMinutes);
        setSettingsLoaded(true);
        dispatch({ type: 'SET_MODE', mode: stored.mode });
        addLog('info', `Settings loaded. Provider: ${stored.provider}; mode: ${stored.mode}.`);
      })
      .catch((error) => {
        if (!alive) return;
        setSettingsLoaded(true);
        addLog('error', `Could not load settings: ${errorMessage(error)}`);
      });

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

  const controlsBusy = running || ['planning', 'executing', 'verifying', 'awaiting_approval'].includes(session.status);
  const canRun = !controlsBusy && ['idle', 'listening', 'done', 'stopped', 'error'].includes(session.status);
  const approvalStep =
    session.plan?.steps.find((step) => requiresApproval(step) || step.requiresApproval) ?? null;
  const budgetSeconds = budgetMinutes * 60;
  const budgetExceeded = elapsed >= budgetSeconds;
  const busyLabel = running ? 'Working…' : session.status.replaceAll('_', ' ');

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">◉</div>
          <div>
            <div className="brand-name">Lumen</div>
            <div className="brand-sub">Linux prototype · no OpenAI models</div>
          </div>
        </div>
        <div className="topbar-status">
          <span className={`status-dot status-${session.status}`} aria-hidden="true" />
          <span data-testid="status">{busyLabel}</span>
          <span className="pill">X11 / XWayland</span>
          <span className="pill pill-safe">AppImage + deb</span>
        </div>
      </header>

      <main className="workspace">
        <aside className="panel sidebar">
          <div className="panel-heading">
            <span>Session</span>
            <span className="eyebrow">Prototype #1</span>
          </div>

          <div className="stack">
            <button
              className="button primary"
              data-testid="start-session"
              onClick={() => void startSession()}
              disabled={!['idle', 'done', 'stopped', 'error'].includes(session.status) || running}
            >
              Start listening
            </button>
            <button
              className="button"
              data-testid="stop-session"
              onClick={stopSession}
              disabled={session.status === 'idle'}
            >
              Stop
            </button>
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
              onChange={(event) => setProvider(event.target.value as ProviderId)}
              disabled={controlsBusy}
            >
              <option value="scripted">Scripted mock (offline)</option>
              <option value="gemini">Gemini 4 Neon (text-only)</option>
            </select>
            <small>
              {provider === 'gemini'
                ? 'Optional real adapter behind a flag; uses your Gemini key and sends only the prompt. No OpenAI models.'
                : 'Deterministic demo plans; no API key or network required.'}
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
              <option value="auto">Auto (xdotool if available)</option>
              <option value="xdotool">xdotool</option>
              <option value="fixture">Fixture (CI)</option>
            </select>
            <small>X11/XWayland first. Driver smoke test moves the cursor and types into the scratch field.</small>
          </label>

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
            <span className="eyebrow">Screen preview</span>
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
            <button className="button" data-testid="stop-capture" onClick={() => void stopCapture()} disabled={!captureOn}>
              Stop capture
            </button>
          </div>
          <div className="meta-line" data-testid="capture-status">
            {captureOn && captureFrame ? `${captureFrame.sourceName} · ${captureFrame.width}×${captureFrame.height}` : 'No capture yet'}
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
        </aside>

        <section className="panel main-panel">
          <div className="panel-heading">
            <span>Ask Lumen</span>
            <span className="eyebrow">mock plan → local actions</span>
          </div>

          <label className="field">
            <span>What should Lumen do?</span>
            <textarea
              data-testid="request-input"
              value={request}
              onChange={(event) => setRequest(event.target.value)}
              rows={3}
              placeholder="Describe a desktop task…"
            />
          </label>

          <div className="row wrap">
            <button
              className="button primary"
              data-testid="plan-request"
              onClick={() => void runCustomPlan()}
              disabled={!canRun}
            >
              Plan request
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

          <div className="divider" />

          <div className="panel-heading">
            <span>Working demo scenarios</span>
            <span className="eyebrow">scripted provider</span>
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
              onClick={() => void runTypeDemo()}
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
            <button
              className="button"
              data-testid="driver-smoke"
              onClick={() => void driverSmoke()}
              disabled={running}
            >
              Driver smoke test
            </button>
          </div>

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
                {session.plan.steps.map((step, index) => (
                  <li key={step.id} className={index === session.stepIndex ? 'step active' : 'step'}>
                    <div>
                      <span className="step-kind">{step.kind}</span>
                      <span>{step.label}</span>
                    </div>
                    {requiresApproval(step) ? <span className="badge">approval</span> : null}
                  </li>
                ))}
              </ol>
            </article>
          ) : (
            <div className="empty-plan">
              <p>No plan yet.</p>
              <p className="muted">Run a demo scenario or plan the request. Lumen shows the plan before anything executes.</p>
            </div>
          )}

          {session.error ? <div className="error" data-testid="error">{session.error}</div> : null}

          <div className="divider" />

          <div className="panel-heading">
            <span>Action log</span>
            <span className="eyebrow" data-testid="overlay-status">{overlayOn ? 'overlay on' : 'overlay off'}</span>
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
              <span data-testid="session-timer">{formatClock(elapsed)} / {formatClock(budgetSeconds)}</span>
            </div>
            <div className="meter-bar">
              <div
                className={`meter-fill ${budgetExceeded ? 'meter-over' : ''}`}
                style={{ width: `${Math.min(100, Math.round((elapsed / budgetSeconds) * 100))}%` }}
              />
            </div>
            <small className={budgetExceeded ? 'danger' : 'muted'}>
              {budgetExceeded ? 'Mock budget reached — stop or reset.' : 'Mock budget only; no API credits are being spent.'}
            </small>
          </div>

          <label className="field">
            <span>Scratch field (driver test target)</span>
            <textarea
              ref={scratchRef}
              data-testid="scratch"
              value={scratch}
              onChange={(event) => setScratch(event.target.value)}
              rows={4}
              placeholder="The xdotool smoke test types here."
            />
          </label>

          <div className="divider" />

          <div className="panel-heading">
            <span>Settings</span>
            <span className="eyebrow">{settingsLoaded ? 'loaded' : 'loading'}</span>
          </div>
          <label className="field">
            <span>Gemini API key (optional)</span>
            <input
              type="password"
              data-testid="gemini-key"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="Only needed when Provider is Gemini"
              autoComplete="off"
              spellCheck={false}
            />
            <small>Stored locally in the app's settings file. Never logged. No OpenAI key is used.</small>
          </label>

          <div className="safety-note">
            <strong>Prototype boundary.</strong> No raw frames are written to disk. Screen capture may show sensitive
            content; keep password managers closed. Approvals pause send/delete actions. Stop or Esc twice halts a session.
          </div>

          <div className="shortcut-note">
            <div><kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>Space</kbd> toggle session</div>
            <div><kbd>Ctrl/Cmd</kbd> + <kbd>Shift</kbd> + <kbd>X</kbd> stop</div>
            <div><kbd>Esc</kbd> twice within 1 second stop (window focused)</div>
          </div>

          <div className="footer-note">
            Linux x64 · Electron · X11/XWayland · This is a working prototype, not the final polished rewrite.
          </div>
        </aside>
      </main>

      {session.status === 'awaiting_approval' && session.plan && approvalStep && (
        <div className="modal" role="dialog" aria-modal="true" aria-label="Approval required" data-testid="approval-modal">
          <div className="modal-card">
            <div className="eyebrow">Approval required</div>
            <h2>{approvalStep.label}</h2>
            <p className="muted">
              Target: <strong>{approvalStep.target ?? '—'}</strong> · Risk: <strong>{approvalStep.risk ?? 'medium'}</strong>
            </p>
            {session.plan.warnings.length > 0 && (
              <div className="warning">
                {session.plan.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </div>
            )}
            <p>Nothing leaves the app until you approve. This is a mock send in the prototype.</p>
            <div className="modal-actions">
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
