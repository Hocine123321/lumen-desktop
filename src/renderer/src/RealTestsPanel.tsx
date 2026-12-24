import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon, type IconName } from './icons';
import { REAL_WORLD_TESTS } from '../../shared/realTests';
import { truncate } from '../../shared/targets';
import type {
  CustomProviderProfile,
  DiagnosticEntry,
  DiagnosticInfo,
  DiagnosticLevel,
  ProviderId,
  RealTestId,
  RealTestPlannerSelection,
  RealTestResult
} from '../../shared/types';

interface RealTestsPanelProps {
  provider: ProviderId;
  apiKey: string;
  opencodeApiKey: string;
  opencodeModel: string;
  customProviders: CustomProviderProfile[];
  customProviderId: string;
  settingsLoaded: boolean;
  settingsDirty: boolean;
  sessionBusy: boolean;
  hidden?: boolean;
  onOpenSettings: (kind: 'gemini' | 'opencode' | 'custom') => void;
}

interface PlannerOption {
  value: string;
  label: string;
  provider: Exclude<ProviderId, 'scripted'>;
  profileId?: string;
  ready: boolean;
  note: string;
}

const FALLBACK_PLANNER: PlannerOption = {
  value: 'gemini',
  label: 'Gemini 4 Neon',
  provider: 'gemini',
  ready: false,
  note: 'no saved key'
};

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

function clockTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function durationLabel(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function statusIcon(status: RealTestResult['status']): IconName {
  if (status === 'passed') return 'check';
  if (status === 'skipped') return 'info';
  return 'alert';
}

function levelIcon(level: DiagnosticLevel): IconName {
  if (level === 'error') return 'alert';
  if (level === 'warn') return 'alert';
  if (level === 'debug') return 'terminal';
  return 'info';
}

export default function RealTestsPanel({
  provider,
  apiKey,
  opencodeApiKey,
  opencodeModel,
  customProviders,
  customProviderId,
  settingsLoaded,
  settingsDirty,
  sessionBusy,
  hidden = false,
  onOpenSettings
}: RealTestsPanelProps) {
  const [plannerValue, setPlannerValue] = useState('');
  const plannerTouched = useRef(false);
  const [results, setResults] = useState<Partial<Record<RealTestId, RealTestResult>>>({});
  const [activeTest, setActiveTest] = useState<RealTestId | null>(null);
  const [runningAll, setRunningAll] = useState(false);
  const [runMessage, setRunMessage] = useState('');
  const [clickCount, setClickCount] = useState(0);

  const [entries, setEntries] = useState<DiagnosticEntry[]>([]);
  const [logInfo, setLogInfo] = useState<DiagnosticInfo | null>(null);
  const [levelFilter, setLevelFilter] = useState<'all' | DiagnosticLevel>('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [logMessage, setLogMessage] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);

  const plannerOptions = useMemo<PlannerOption[]>(() => {
    const list: PlannerOption[] = [
      {
        value: 'gemini',
        label: 'Gemini 4 Neon',
        provider: 'gemini',
        ready: Boolean(apiKey.trim()),
        note: apiKey.trim() ? 'saved key' : 'no saved key (GEMINI_API_KEY may be set)'
      },
      {
        value: 'opencode',
        label: `OpenCode Console${opencodeModel ? ` · ${opencodeModel}` : ''}`,
        provider: 'opencode',
        ready: Boolean(opencodeApiKey.trim()),
        note: opencodeApiKey.trim()
          ? 'saved key'
          : 'no saved key (OPENCODE_API_KEY may be set)'
      }
    ];
    for (const profile of customProviders) {
      list.push({
        value: `custom:${profile.id}`,
        label: `Custom · ${profile.name}`,
        provider: 'custom',
        profileId: profile.id,
        ready: true,
        note: profile.model
      });
    }
    return list;
  }, [apiKey, opencodeApiKey, opencodeModel, customProviders]);

  const defaultPlannerValue = useMemo(() => {
    const hasCustom = (id: string): boolean => customProviders.some((profile) => profile.id === id);
    if (provider === 'custom' && hasCustom(customProviderId)) return `custom:${customProviderId}`;
    if (provider === 'gemini' || provider === 'opencode') return provider;
    const ready = plannerOptions.find((option) => option.ready);
    return ready?.value ?? plannerOptions[0]?.value ?? 'gemini';
  }, [provider, customProviderId, customProviders, plannerOptions]);

  const effectivePlannerValue = useMemo(() => {
    const wanted = plannerTouched.current && plannerValue ? plannerValue : defaultPlannerValue;
    return plannerOptions.some((option) => option.value === wanted)
      ? wanted
      : plannerOptions[0]?.value ?? 'gemini';
  }, [plannerValue, defaultPlannerValue, plannerOptions]);

  const selectedOption =
    plannerOptions.find((option) => option.value === effectivePlannerValue) ??
    plannerOptions[0] ??
    FALLBACK_PLANNER;

  const refreshLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const [list, info] = await Promise.all([
        window.lumen.logsList(1500),
        window.lumen.logsInfo()
      ]);
      setEntries(list);
      setLogInfo(info);
    } catch (error) {
      setLogMessage(`Could not load logs: ${errorMessage(error)}`);
    } finally {
      setLogsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshLogs();
    const unsubscribe = window.lumen.onLogEntry((entry) => {
      setEntries((previous) => {
        if (previous.some((item) => item.id === entry.id)) return previous;
        return [entry, ...previous].slice(0, 1500);
      });
    });
    return unsubscribe;
  }, [refreshLogs]);

  const categories = useMemo(
    () => Array.from(new Set(entries.map((entry) => entry.category))).sort(),
    [entries]
  );

  const visibleEntries = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (categoryFilter !== 'all' && entry.category !== categoryFilter) return false;
      if (!needle) return true;
      return `${entry.category} ${entry.message} ${entry.data ?? ''}`
        .toLowerCase()
        .includes(needle);
    });
  }, [entries, levelFilter, categoryFilter, search]);

  const running = activeTest !== null || runningAll;

  const runOne = async (testId: RealTestId): Promise<RealTestResult> => {
    const option = selectedOption;
    const selection: RealTestPlannerSelection =
      option.provider === 'custom'
        ? { provider: 'custom', profileId: option.profileId }
        : { provider: option.provider };
    try {
      const result = await window.lumen.runRealTest({ testId, planner: selection });
      setResults((previous) => ({ ...previous, [testId]: result }));
      return result;
    } catch (error) {
      const result: RealTestResult = {
        testId,
        status: 'failed',
        message: errorMessage(error),
        durationMs: 0,
        details: []
      };
      setResults((previous) => ({ ...previous, [testId]: result }));
      return result;
    }
  };

  const runSingle = async (testId: RealTestId): Promise<void> => {
    if (running || sessionBusy) return;
    setRunMessage('');
    setActiveTest(testId);
    try {
      await runOne(testId);
    } finally {
      setActiveTest(null);
    }
  };

  const runAll = async (): Promise<void> => {
    if (running || sessionBusy) return;
    setRunMessage('');
    setRunningAll(true);
    const summary: string[] = [];
    try {
      for (const test of REAL_WORLD_TESTS) {
        setActiveTest(test.id);
        const result = await runOne(test.id);
        summary.push(`${test.title}: ${result.status}`);
        setActiveTest(null);
      }
      setRunMessage(`Run all finished — ${summary.join(' · ')}`);
    } finally {
      setActiveTest(null);
      setRunningAll(false);
    }
  };

  const copyLogs = async (): Promise<void> => {
    try {
      const copied = await window.lumen.logsCopy();
      if (copied) {
        setLogMessage('Logs copied to clipboard.');
        return;
      }
      const text = await window.lumen.logsExport();
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setLogMessage('Logs copied to clipboard.');
        return;
      }
      setLogMessage('Could not copy logs.');
    } catch (error) {
      setLogMessage(`Could not copy logs: ${errorMessage(error)}`);
    }
  };

  const revealLogs = async (): Promise<void> => {
    try {
      const result = await window.lumen.logsReveal();
      setLogMessage(result.detail);
    } catch (error) {
      setLogMessage(`Could not open the log folder: ${errorMessage(error)}`);
    }
  };

  const clearLogs = async (): Promise<void> => {
    try {
      await window.lumen.logsClear();
      await refreshLogs();
      setLogMessage('Logs cleared.');
    } catch (error) {
      setLogMessage(`Could not clear logs: ${errorMessage(error)}`);
    }
  };

  const currentPlannerLabel = selectedOption?.label ?? 'Live planner';

  return (
    <div
      id="view-panel-tests"
      role="tabpanel"
      aria-labelledby="view-tab-tests"
      className="tests-layout"
      data-testid="tests-logs-panel"
      hidden={hidden}
    >
      <header className="tests-head">
        <div>
          <span className="section-label">Tests &amp; logs</span>
          <h1>Real-world tests</h1>
          <p className="workspace-lead">
            Exercise Lumen end to end with your selected live AI planner and the real desktop.
            Tests only click the Test button, type into Lumen&apos;s scratch field, or close a
            temporary dialog — nothing is sent or deleted.
          </p>
        </div>
        <div className="tests-plauncher">
          <label className="field">
            <span>Live AI planner</span>
            <div className="select-wrap">
              <select
                data-testid="real-test-planner"
                value={effectivePlannerValue}
                onChange={(event) => {
                  plannerTouched.current = true;
                  setPlannerValue(event.target.value);
                }}
                disabled={running}
              >
                {plannerOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label} · {option.ready ? option.note : 'needs setup'}
                  </option>
                ))}
              </select>
              <Icon name="chevronDown" size={14} className="select-caret" />
            </div>
            <small>
              Saved settings are used. Scripted mode is not accepted; every test calls the real
              AI planner.
            </small>
          </label>
          <div className="row gap-sm wrap">
            <button
              type="button"
              className="button primary"
              data-testid="real-test-run-all"
              onClick={() => void runAll()}
              disabled={running || sessionBusy}
            >
              <Icon name="play" size={15} />
              {runningAll ? 'Running all…' : 'Run all tests'}
            </button>
            {selectedOption && !selectedOption.ready ? (
              <button
                type="button"
                className="button button-quiet"
                onClick={() =>
                  onOpenSettings(
                    selectedOption.provider === 'custom' ? 'custom' : selectedOption.provider
                  )
                }
                disabled={running}
              >
                <Icon name="sliders" size={15} />
                Open Settings
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {!settingsLoaded ? (
        <p className="notice notice-info" data-testid="real-test-settings-loading">
          Loading saved settings…
        </p>
      ) : null}
      {sessionBusy ? (
        <p className="notice notice-warning" data-testid="real-test-busy-note">
          A session is running. Stop it before running real-world tests so clicks reach the right
          window.
        </p>
      ) : null}
      {settingsDirty ? (
        <p className="notice notice-warning" data-testid="real-test-unsaved-note">
          Settings have unsaved changes. Save settings first — real-world tests use the saved
          planner and key.
        </p>
      ) : null}
      {selectedOption && !selectedOption.ready && !settingsDirty && settingsLoaded ? (
        <p className="notice notice-warning" data-testid="real-test-planner-warning">
          {currentPlannerLabel} has no saved API key. Add one in Settings (or set the environment
          variable) before running.
        </p>
      ) : null}
      {runMessage ? (
        <p className="notice notice-info" data-testid="real-test-run-message">
          {runMessage}
        </p>
      ) : null}

      <section className="settings-section" aria-label="Real-world test suite">
        <div className="test-grid">
          {REAL_WORLD_TESTS.map((test) => {
            const result = results[test.id];
            const isActive = activeTest === test.id;
            const status = isActive ? 'running' : result?.status ?? 'idle';
            return (
              <article
                key={test.id}
                className={`settings-card test-card test-card-${status}`}
                data-testid={`real-test-card-${test.id}`}
              >
                <header className="test-card-head">
                  <div>
                    <span className="section-label">Real-world test</span>
                    <h2>{test.title}</h2>
                  </div>
                  <span
                    className={`test-status test-status-${status}`}
                    data-testid={`real-test-status-${test.id}`}
                    role="status"
                    aria-live="polite"
                  >
                    {isActive ? 'Running…' : status === 'idle' ? 'Not run' : status}
                  </span>
                </header>
                <p className="test-card-description">{test.description}</p>
                <div className="test-card-actions">
                  <button
                    type="button"
                    className="button button-quiet button-small"
                    data-testid={`real-test-run-${test.id}`}
                    onClick={() => void runSingle(test.id)}
                    disabled={running || sessionBusy}
                  >
                    <Icon name="play" size={14} />
                    {isActive ? 'Running…' : 'Run test'}
                  </button>
                  {result ? (
                    <span className="test-duration">
                      {durationLabel(result.durationMs)}
                    </span>
                  ) : null}
                </div>
                {result ? (
                  <div
                    className={`test-result test-result-${result.status}`}
                    data-testid={`real-test-result-${test.id}`}
                  >
                    <p className="test-result-message">
                      <Icon name={statusIcon(result.status)} size={15} />
                      <span>{result.message}</span>
                    </p>
                    {result.details.length > 0 ? (
                      <details className="test-details">
                        <summary>Details ({result.details.length})</summary>
                        <ul>
                          {result.details.map((detail, index) => (
                            <li key={`${index}-${detail}`}>{detail}</li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </section>

      <section className="settings-card click-target-card" aria-label="Click target">
        <div>
          <span className="section-label">Safe click target</span>
          <h2>Click target</h2>
          <p>
            The <strong>AI clicks the Test button</strong> test asks the planner to click this
            button. Clicks are counted below, and you can click it yourself too.
          </p>
        </div>
        <div className="click-target-side">
          <button
            type="button"
            className="click-target-button"
            data-testid="real-test-click-target"
            data-click-count={clickCount}
            onClick={() => setClickCount((value) => value + 1)}
          >
            <Icon name="plus" size={18} />
            Click target
          </button>
          <span className="click-target-count" data-testid="real-test-click-count">
            {clickCount} click{clickCount === 1 ? '' : 's'}
          </span>
        </div>
      </section>

      <section className="settings-card diagnostics-panel" aria-label="Diagnostic logs">
        <header className="diagnostics-head">
          <div>
            <span className="section-label">Diagnostics</span>
            <h2>Activity logs</h2>
            <p>
              Local log of planning, observation, actions, capture, window focus, and tests. API
              keys and custom header values are redacted. Logs never leave this computer.
            </p>
          </div>
          <div className="diagnostics-actions">
            <button
              type="button"
              className="button button-quiet button-small"
              data-testid="logs-refresh"
              onClick={() => void refreshLogs()}
              disabled={logsLoading}
            >
              <Icon name="refresh" size={14} />
              {logsLoading ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="button button-quiet button-small"
              data-testid="logs-copy"
              onClick={() => void copyLogs()}
            >
              <Icon name="save" size={14} />
              Copy logs
            </button>
            <button
              type="button"
              className="button button-quiet button-small"
              data-testid="logs-reveal"
              onClick={() => void revealLogs()}
            >
              <Icon name="terminal" size={14} />
              Open log folder
            </button>
            <button
              type="button"
              className="button stop-button button-small"
              data-testid="logs-clear"
              onClick={() => void clearLogs()}
            >
              <Icon name="trash" size={14} />
              Clear logs
            </button>
          </div>
        </header>

        <div className="diagnostics-meta">
          <span className="diagnostics-path" title={logInfo?.file ?? ''}>
            <Icon name="terminal" size={14} />
            <code>{logInfo?.file || 'log file path loading…'}</code>
          </span>
          <span className="diagnostics-count">
            {entries.length} shown in app
            {logInfo ? ` · ${logInfo.entryCount} buffered` : ''}
          </span>
        </div>

        <div className="diagnostics-toolbar">
          <label className="field field-inline">
            <span>Level</span>
            <div className="select-wrap">
              <select
                data-testid="logs-level-filter"
                value={levelFilter}
                onChange={(event) =>
                  setLevelFilter(event.target.value as 'all' | DiagnosticLevel)
                }
              >
                <option value="all">All levels</option>
                <option value="debug">Debug</option>
                <option value="info">Info</option>
                <option value="warn">Warning</option>
                <option value="error">Error</option>
              </select>
              <Icon name="chevronDown" size={14} className="select-caret" />
            </div>
          </label>
          <label className="field field-inline">
            <span>Category</span>
            <div className="select-wrap">
              <select
                data-testid="logs-category-filter"
                value={categoryFilter}
                onChange={(event) => setCategoryFilter(event.target.value)}
              >
                <option value="all">All categories</option>
                {categories.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
              <Icon name="chevronDown" size={14} className="select-caret" />
            </div>
          </label>
          <label className="field field-inline diagnostics-search">
            <span>Filter</span>
            <input
              type="search"
              data-testid="logs-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search messages…"
              spellCheck={false}
            />
          </label>
        </div>

        {logMessage ? (
          <p className="notice notice-info" data-testid="logs-message">
            {logMessage}
          </p>
        ) : null}

        <div
          className="diagnostics-list"
          data-testid="diagnostics-list"
          role="log"
          aria-live="polite"
        >
          {visibleEntries.length === 0 ? (
            <div className="empty-state empty-state-compact">
              <span className="empty-icon">
                <Icon name="terminal" size={20} />
              </span>
              <h3>No log entries match</h3>
              <p>
                {entries.length === 0
                  ? 'Activity will appear here as Lumen observes, plans, and acts.'
                  : 'Try a different level, category, or search.'}
              </p>
            </div>
          ) : (
            visibleEntries.slice(0, 400).map((entry) => (
              <div
                key={entry.id}
                className={`diag-entry diag-${entry.level}`}
                data-testid="diagnostics-entry"
              >
                <span className="diag-time">{clockTime(entry.timestamp)}</span>
                <span className="diag-level" aria-hidden="true">
                  <Icon name={levelIcon(entry.level)} size={13} />
                </span>
                <span className="diag-level-label">{entry.level}</span>
                <span className="diag-category">{entry.category}</span>
                <div className="diag-body">
                  <span className="diag-message">{entry.message}</span>
                  {entry.data ? (
                    <span className="diag-data">{truncate(entry.data, 600)}</span>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>
        {visibleEntries.length > 400 ? (
          <p className="field-note">
            Showing the newest 400 of {visibleEntries.length} matching entries. Copy logs to see
            everything.
          </p>
        ) : null}
      </section>
    </div>
  );
}
