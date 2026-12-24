import type { ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import { phaseLabel, updateChannelLabel } from '../../shared/updates';
import type { UpdateHistoryEntry, UpdateState } from '../../shared/types';

type NoteBlock =
  | { type: 'heading'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'paragraph'; text: string };

function versionLabel(version?: string): string {
  if (!version) return '';
  return version.trim().startsWith('v') ? version.trim() : `v${version.trim()}`;
}

export function formatUpdateDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function parseReleaseNotes(notes?: string): NoteBlock[] {
  if (!notes || !notes.trim()) return [];
  const blocks: NoteBlock[] = [];
  let list: string[] | null = null;
  const flushList = (): void => {
    if (list && list.length > 0) blocks.push({ type: 'list', items: list });
    list = null;
  };
  for (const rawLine of notes.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushList();
      blocks.push({ type: 'heading', text: heading[2].trim() });
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      if (!list) list = [];
      list.push(bullet[1].trim());
      continue;
    }
    flushList();
    blocks.push({ type: 'paragraph', text: line });
  }
  flushList();
  return blocks;
}

export function ReleaseNotes({
  notes,
  version,
  tag,
  publishedAt
}: {
  notes?: string;
  version?: string;
  tag?: string;
  publishedAt?: string;
}): ReactNode {
  const blocks = parseReleaseNotes(notes);
  if (blocks.length === 0) return null;
  return (
    <div className="release-notes" data-testid="release-notes">
      {version || tag || publishedAt ? (
        <div className="release-notes-meta">
          {version ? <span className="badge badge-ok">{versionLabel(version)}</span> : null}
          {tag && tag !== versionLabel(version) ? <span className="badge">{tag}</span> : null}
          {publishedAt ? (
            <span className="release-notes-date">
              Published <time dateTime={publishedAt}>{formatUpdateDate(publishedAt)}</time>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="release-notes-body">
        {blocks.map((block, index) => {
          if (block.type === 'heading') {
            return (
              <h4 className="release-notes-heading" key={`heading-${index}`}>
                {block.text}
              </h4>
            );
          }
          if (block.type === 'list') {
            return (
              <ul className="release-notes-list" key={`list-${index}`}>
                {block.items.map((item, itemIndex) => (
                  <li key={`item-${index}-${itemIndex}`}>{item}</li>
                ))}
              </ul>
            );
          }
          return (
            <p className="release-notes-paragraph" key={`p-${index}`}>
              {block.text}
            </p>
          );
        })}
      </div>
    </div>
  );
}

export function WhatsNewSection({
  state,
  testId = 'whats-new',
  title = "What's New"
}: {
  state: UpdateState | null;
  testId?: string;
  title?: string;
}): ReactNode {
  const version = state?.latestVersion;
  const channel = state?.channel ?? 'stable';
  const notes = state?.releaseNotes;
  const hasNotes = Boolean(notes && notes.trim());
  return (
    <section className="settings-card update-notes-card" data-testid={testId}>
      <header className="card-heading">
        <span className="card-icon">
          <Icon name="spark" size={20} />
        </span>
        <div>
          <h3>{title}</h3>
          <p>
            {hasNotes
              ? `Signed release notes from the ${updateChannelLabel(channel)} channel${
                  version ? ` for ${versionLabel(version)}` : ''
                }.`
              : `Signed release notes from the ${updateChannelLabel(channel)} channel appear here.`}
          </p>
        </div>
      </header>
      {hasNotes ? (
        <ReleaseNotes
          notes={notes}
          version={version}
          tag={state?.releaseTag}
          publishedAt={state?.releasePublishedAt}
        />
      ) : (
        <div className="empty-state empty-state-compact" data-testid={`${testId}-empty`}>
          <span className="empty-icon">
            <Icon name="list" size={18} />
          </span>
          <h3>No release notes yet</h3>
          <p>
            Check for updates to load signed release notes from the {updateChannelLabel(channel)}{' '}
            channel.
          </p>
        </div>
      )}
    </section>
  );
}

const HISTORY_COPY: Record<UpdateHistoryEntry['action'], { label: string; icon: IconName }> = {
  installed: { label: 'Installed', icon: 'download' },
  downloaded: { label: 'Downloaded', icon: 'download' },
  healthy: { label: 'Health check passed', icon: 'shield' },
  'rolled-back': { label: 'Rolled back', icon: 'refresh' }
};

export function UpdateHistorySection({
  state,
  testId = 'update-history',
  title = 'Update history'
}: {
  state: UpdateState | null;
  testId?: string;
  title?: string;
}): ReactNode {
  const history = state?.history ?? [];
  return (
    <section className="settings-card update-history-card" data-testid={testId}>
      <header className="card-heading">
        <span className="card-icon">
          <Icon name="clock" size={20} />
        </span>
        <div>
          <h3>{title}</h3>
          <p>Recent installs, verified downloads, health checks, and rollbacks on this install.</p>
        </div>
      </header>
      {history.length === 0 ? (
        <div className="empty-state empty-state-compact" data-testid={`${testId}-empty`}>
          <span className="empty-icon">
            <Icon name="clock" size={18} />
          </span>
          <h3>No update history yet</h3>
          <p>Installs, verified downloads, health checks, and rollbacks appear here.</p>
        </div>
      ) : (
        <ol className="update-history-list" data-testid={`${testId}-list`}>
          {history.map((entry) => {
            const copy = HISTORY_COPY[entry.action];
            const versionText =
              entry.action === 'rolled-back'
                ? `${versionLabel(entry.version)} → ${versionLabel(entry.previousVersion ?? 'previous')}`
                : versionLabel(entry.version);
            return (
              <li
                key={entry.id}
                className={`update-history-item ${entry.action === 'rolled-back' ? 'is-rollback' : ''}`}
                data-action={entry.action}
              >
                <span className="history-icon">
                  <Icon name={copy.icon} size={16} />
                </span>
                <div className="history-copy">
                  <strong>{copy.label}</strong>
                  <span className="history-version">
                    {versionText} · {updateChannelLabel(entry.channel)}
                    {entry.action === 'installed' && entry.previousVersion
                      ? ` · from ${versionLabel(entry.previousVersion)}`
                      : ''}
                  </span>
                  {entry.reason ? (
                    <span className="history-reason">Reason: {entry.reason}</span>
                  ) : null}
                </div>
                <time className="history-time" dateTime={entry.at}>
                  {formatUpdateDate(entry.at)}
                </time>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export interface UpdatesCenterProps {
  state: UpdateState | null;
  busy: boolean;
  actionBusy: boolean;
  sessionActive: boolean;
  onCheck: () => void;
  onInstallAndRestart: () => void;
  onRestart: () => void;
  onRollback: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

export function UpdatesCenter({
  state,
  busy,
  actionBusy,
  sessionActive,
  onCheck,
  onInstallAndRestart,
  onRestart,
  onRollback,
  onOpenSettings,
  onClose
}: UpdatesCenterProps): ReactNode {
  const phase = state?.phase ?? 'idle';
  const unavailableBusy = busy || actionBusy;
  const canInstall = ['available', 'blocked'].includes(phase);
  const installSupported = state?.installSupported !== false;
  const canRestart = Boolean(state?.requiresRestart) && phase !== 'restarting';
  const canRollback = Boolean(state?.canRollback) && !unavailableBusy;
  const statusIcon: IconName =
    phase === 'error' ? 'alert' : unavailableBusy && phase !== 'restarting' ? 'refresh' : 'download';
  const version = state?.availableVersion ?? state?.latestVersion;
  const installLabel =
    phase === 'restart-required'
      ? 'Restart now'
      : installSupported
        ? 'Update & restart'
        : 'Download update';
  const details: string[] = [];
  if (state?.availableVersion) {
    details.push(
      `Feed: ${state.availableVersion}${state.releaseTag ? ` · ${state.releaseTag}` : ''}${
        typeof state.rolloutPercent === 'number'
          ? ` · rollout ${state.rolloutPercent}% (bucket ${state.rolloutBucket ?? 0}%)`
          : ''
      }`
    );
  }
  if (state?.artifactName) {
    details.push(
      `Artifact: ${state.artifactName}${state.artifactPath ? ` · ${state.artifactPath}` : ''}`
    );
  }
  if (state?.lastUpdate) {
    details.push(
      `Last update: ${state.lastUpdate.version}${
        state.lastUpdate.healthyAt ? ' · health check passed' : ' · awaiting post-update health check'
      }`
    );
  }
  if (state?.lastRollback) {
    details.push(
      `Last rollback: ${state.lastRollback.from} → ${state.lastRollback.to} (${state.lastRollback.reason})`
    );
  }

  return (
    <div className="updates-center">
      <div className="updates-center-head-wrap">
        <div className="modal-top updates-center-head">
          <span className="modal-icon">
            <Icon name="download" size={22} />
          </span>
          <div>
            <span className="section-label">Updates center</span>
            <h2>Updates and What&apos;s New</h2>
          </div>
          <button
            type="button"
            className="icon-button updates-center-close"
            data-testid="updates-center-close"
            aria-label="Close Updates center"
            title="Close"
            onClick={onClose}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
      </div>

      <div className="updates-center-body">
        <section
          className={`settings-card update-card ${phase === 'error' ? 'is-error' : ''}`}
          data-testid="updates-center-status"
          aria-busy={unavailableBusy}
        >
        <div className="update-head">
          <span className="card-icon">
            <Icon name={statusIcon} size={20} />
          </span>
          <div>
            <span className="section-label">Update status</span>
            <strong className="update-phase">{phaseLabel(phase)}</strong>
            <span className="update-version">
              {versionLabel(state?.currentVersion)} ·{' '}
              {updateChannelLabel(state?.channel ?? 'stable')} channel
            </span>
          </div>
        </div>
        <p className="update-message" data-testid="updates-center-message">
          {state?.message ??
            'Signed stable/beta updates are checked when idle and pause during an active session.'}
        </p>
        {details.length > 0 ? (
          <div className="update-details">
            {details.map((line) => (
              <div className="update-detail" key={line}>
                {line}
              </div>
            ))}
          </div>
        ) : null}
        {sessionActive && canInstall ? (
          <p className="notice notice-warning">Update paused while a session is active.</p>
        ) : null}
        {state && state.installSupported === false ? (
          <p className="notice notice-info">
            Non-AppImage build: the verified .deb is saved for your package manager.
          </p>
        ) : null}
        <div className="row wrap update-actions">
          {canInstall ? (
            <button
              type="button"
              className="button primary"
              data-testid="update-install-restart"
              onClick={onInstallAndRestart}
              disabled={unavailableBusy}
            >
              <Icon name="download" size={15} />
              {installLabel}
              {version && phase !== 'restart-required' ? ` ${versionLabel(version)}` : ''}
            </button>
          ) : null}
          {canRestart ? (
            <button
              type="button"
              className="button primary"
              data-testid="updates-center-restart"
              onClick={onRestart}
              disabled={unavailableBusy}
            >
              <Icon name="refresh" size={15} />
              Restart now
            </button>
          ) : null}
          <button
            type="button"
            className="button button-quiet"
            data-testid="updates-center-check"
            onClick={onCheck}
            disabled={unavailableBusy}
          >
            <Icon name="refresh" size={15} />
            Check for updates
          </button>
          {canRollback ? (
            <button
              type="button"
              className="button button-quiet"
              data-testid="updates-center-rollback"
              onClick={onRollback}
            >
              <Icon name="shield" size={15} />
              Roll back
            </button>
          ) : null}
        </div>
      </section>

      <WhatsNewSection state={state} testId="updates-center-whats-new" />
      <UpdateHistorySection state={state} testId="updates-center-history" />

      <div className="modal-actions updates-center-actions">
        <button
          type="button"
          className="button button-quiet"
          data-testid="updates-center-settings"
          onClick={onOpenSettings}
        >
          <Icon name="sliders" size={15} />
          Open Settings → Updates
        </button>
      </div>
      </div>
    </div>
  );
}

export function UpdateBanner({
  state,
  onPrimary,
  onWhatsNew,
  onDismiss
}: {
  state: UpdateState;
  onPrimary: () => void;
  onWhatsNew: () => void;
  onDismiss: () => void;
}): ReactNode {
  const phase = state.phase;
  const installSupported = state.installSupported !== false;
  const version = state.availableVersion ?? state.latestVersion;
  const primaryLabel =
    phase === 'available' || phase === 'blocked'
      ? installSupported
        ? `Update & restart${version ? ` ${versionLabel(version)}` : ''}`
        : `Download update${version ? ` ${versionLabel(version)}` : ''}`
      : phase === 'restart-required'
        ? 'Restart now'
        : phase === 'downloaded'
          ? 'Details'
          : 'Details';
  const icon: IconName = phase === 'error' ? 'alert' : 'download';
  return (
    <section
      className={`updates-banner ${phase === 'error' ? 'is-error' : ''}`}
      data-testid="updates-banner"
      aria-live="polite"
    >
      <span className="updates-banner-icon">
        <Icon name={icon} size={20} />
      </span>
      <div className="updates-banner-copy">
        <strong>{phaseLabel(phase)}</strong>
        <p>
          {state.message ??
            (version
              ? `Update ${versionLabel(version)} is ready on the ${updateChannelLabel(state.channel)} channel.`
              : 'An update is ready.')}
        </p>
      </div>
      <div className="updates-banner-actions">
        <button
          type="button"
          className="button primary"
          data-testid="updates-banner-action"
          onClick={onPrimary}
        >
          {primaryLabel}
        </button>
        <button
          type="button"
          className="button button-quiet"
          data-testid="updates-banner-whats-new"
          onClick={onWhatsNew}
        >
          What&apos;s new
        </button>
        <button
          type="button"
          className="icon-button updates-banner-dismiss"
          data-testid="updates-banner-dismiss"
          aria-label="Dismiss update banner"
          title="Dismiss"
          onClick={onDismiss}
        >
          <Icon name="x" size={16} />
        </button>
      </div>
    </section>
  );
}
