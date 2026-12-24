import { createHash, randomUUID, verify } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_UPDATE_FEED_BASE,
  MAX_HEALTH_ATTEMPTS,
  isManifestUpdateCandidate,
  isRolloutEligible,
  manifestSigningPayload,
  normalizeArch,
  rolloutBucket,
  selectUpdateArtifact
} from '../shared/updates';
import { updateManifestSchema } from '../shared/updateSchemas';
import type {
  UpdateArtifact,
  UpdateChannel,
  UpdateHistoryEntry,
  UpdateManifest,
  UpdatePhase,
  UpdatePreferences,
  UpdateState
} from '../shared/types';

export interface UpdateManagerOptions {
  currentVersion: string;
  userDataDir: string;
  feedBaseUrl?: string;
  targetPath?: string | null;
  arch?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  relaunch?: (executablePath: string) => void;
  onState?: (state: UpdateState) => void;
  healthMinUptimeMs?: number;
  healthTimeoutMs?: number;
  maxHealthAttempts?: number;
  autoInstallDelayMs?: number;
  pinnedPublicKeyPem?: string;
  channel?: UpdateChannel;
  autoUpdate?: boolean;
}

interface PendingUpdate {
  version: string;
  previousVersion: string;
  previousPath: string;
  targetPath: string;
  channel: UpdateChannel;
  tag: string;
  attempts: number;
  installedAt: string;
}

interface PersistedFeed {
  channel: UpdateChannel;
  version: string;
  tag: string;
  publishedAt: string;
  notes: string;
}

interface PersistedUpdateState {
  schemaVersion: 1;
  installId: string;
  lastCheckedAt?: string;
  lastFeed?: PersistedFeed;
  history?: UpdateHistoryEntry[];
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
  pendingUpdate?: PendingUpdate;
}

const HEALTH_MIN_UPTIME_MS = 4000;
const HEALTH_TIMEOUT_MS = 20_000;
const AUTO_INSTALL_DELAY_MS = 800;
const MAX_HISTORY_ENTRIES = 20;
const HISTORY_ACTIONS = new Set(['installed', 'downloaded', 'healthy', 'rolled-back']);

function normalizeLastFeed(value: unknown): PersistedFeed | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const feed = value as Partial<PersistedFeed>;
  if (feed.channel !== 'stable' && feed.channel !== 'beta') return undefined;
  if (
    typeof feed.version !== 'string' ||
    typeof feed.tag !== 'string' ||
    typeof feed.publishedAt !== 'string' ||
    typeof feed.notes !== 'string'
  ) {
    return undefined;
  }
  return {
    channel: feed.channel,
    version: feed.version,
    tag: feed.tag,
    publishedAt: feed.publishedAt,
    notes: feed.notes
  };
}

function normalizeHistory(value: unknown): UpdateHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: UpdateHistoryEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Partial<UpdateHistoryEntry>;
    if (
      typeof entry.id !== 'string' ||
      !entry.id ||
      typeof entry.version !== 'string' ||
      !entry.version ||
      (entry.channel !== 'stable' && entry.channel !== 'beta') ||
      typeof entry.action !== 'string' ||
      !HISTORY_ACTIONS.has(entry.action) ||
      typeof entry.at !== 'string' ||
      !entry.at
    ) {
      continue;
    }
    entries.push({
      id: entry.id,
      version: entry.version,
      ...(typeof entry.previousVersion === 'string' && entry.previousVersion
        ? { previousVersion: entry.previousVersion }
        : {}),
      channel: entry.channel,
      action: entry.action as UpdateHistoryEntry['action'],
      at: entry.at,
      ...(typeof entry.reason === 'string' && entry.reason ? { reason: entry.reason } : {})
    });
    if (entries.length >= MAX_HISTORY_ENTRIES) break;
  }
  return entries;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class UpdateManager {
  private readonly currentVersion: string;
  private readonly userDataDir: string;
  private readonly feedBaseUrl: string;
  private readonly targetPath: string | null;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly relaunch?: (executablePath: string) => void;
  private readonly onState?: (state: UpdateState) => void;
  private readonly healthMinUptimeMs: number;
  private readonly healthTimeoutMs: number;
  private readonly maxHealthAttempts: number;
  private readonly autoInstallDelayMs: number;
  private readonly pinnedPublicKeyPem?: string;

  private installId = '';
  private persisted: PersistedUpdateState = { schemaVersion: 1, installId: '', history: [] };
  private channel: UpdateChannel = 'stable';
  private autoUpdate = true;
  private phase: UpdatePhase = 'idle';
  private message = 'Updates have not been checked yet.';
  private availableVersion?: string;
  private releaseTag?: string;
  private artifactName?: string;
  private artifactPath?: string;
  private rolloutBucketValue?: number;
  private rolloutPercentValue?: number;
  private manifest: UpdateManifest | null = null;
  private readyDownload?: {
    filePath: string;
    artifact: UpdateArtifact;
    manifest: UpdateManifest;
  };
  private sessionActive = false;
  private deferredAuto = false;
  private healthStartAt: number | null = null;
  private windowLoaded = false;
  private rendererReady = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthMinTimer: NodeJS.Timeout | null = null;
  private autoTimer: NodeJS.Timeout | null = null;

  constructor(options: UpdateManagerOptions) {
    this.currentVersion = options.currentVersion;
    this.userDataDir = options.userDataDir;
    this.feedBaseUrl = (options.feedBaseUrl || DEFAULT_UPDATE_FEED_BASE).replace(/\/+$/, '');
    this.targetPath = options.targetPath ? path.resolve(options.targetPath) : null;
    this.arch = normalizeArch(options.arch ?? process.arch);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.relaunch = options.relaunch;
    this.onState = options.onState;
    this.healthMinUptimeMs = options.healthMinUptimeMs ?? HEALTH_MIN_UPTIME_MS;
    this.healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    this.maxHealthAttempts = options.maxHealthAttempts ?? MAX_HEALTH_ATTEMPTS;
    this.autoInstallDelayMs = options.autoInstallDelayMs ?? AUTO_INSTALL_DELAY_MS;
    this.pinnedPublicKeyPem = options.pinnedPublicKeyPem?.trim() || undefined;
    this.channel = options.channel ?? 'stable';
    this.autoUpdate = options.autoUpdate ?? true;
  }

  private get stateFile(): string {
    return path.join(this.userDataDir, 'update-state.json');
  }

  private get updatesDir(): string {
    return path.join(this.userDataDir, 'updates');
  }

  private emit(): void {
    this.onState?.(this.getState());
  }

  getState(): UpdateState {
    const backupPath = this.targetPath ? `${this.targetPath}.previous` : '';
    const canRollback = Boolean(
      this.targetPath &&
        backupPath &&
        existsSync(backupPath) &&
        (this.persisted.pendingUpdate || this.persisted.lastUpdate)
    );
    const requiresRestart =
      this.phase === 'restart-required' ||
      this.phase === 'rolled-back' ||
      this.phase === 'restarting';
    const blockedBySession =
      this.sessionActive &&
      ['available', 'blocked', 'downloading', 'verifying'].includes(this.phase);
    const lastFeed = this.currentFeed();
    return {
      phase: this.phase,
      currentVersion: this.currentVersion,
      channel: this.channel,
      availableVersion: this.availableVersion,
      latestVersion: lastFeed?.version ?? this.availableVersion ?? this.manifest?.version,
      releaseTag: this.releaseTag ?? lastFeed?.tag,
      releasePublishedAt: lastFeed?.publishedAt,
      releaseNotes: lastFeed?.notes,
      history: [...(this.persisted.history ?? [])],
      message: this.message,
      artifactName: this.artifactName,
      artifactPath: this.artifactPath,
      installSupported: Boolean(this.targetPath),
      requiresRestart,
      blockedBySession,
      canRollback,
      rolloutBucket: this.rolloutBucketValue,
      rolloutPercent: this.rolloutPercentValue,
      lastCheckedAt: this.persisted.lastCheckedAt,
      lastUpdate: this.persisted.lastUpdate,
      lastRollback: this.persisted.lastRollback,
      pendingHealthCheck: this.phase === 'health-check'
    };
  }

  private currentFeed(): PersistedFeed | undefined {
    const feed = this.persisted.lastFeed;
    if (!feed || feed.channel !== this.channel) return undefined;
    return feed;
  }

  private recordHistory(
    entry: Pick<UpdateHistoryEntry, 'version' | 'channel' | 'action'> & {
      previousVersion?: string;
      reason?: string;
    }
  ): void {
    const record: UpdateHistoryEntry = {
      id: randomUUID(),
      version: entry.version,
      ...(entry.previousVersion ? { previousVersion: entry.previousVersion } : {}),
      channel: entry.channel,
      action: entry.action,
      at: new Date(this.now()).toISOString(),
      ...(entry.reason ? { reason: entry.reason } : {})
    };
    this.persisted.history = [record, ...(this.persisted.history ?? [])].slice(
      0,
      MAX_HISTORY_ENTRIES
    );
  }

  setPreferences(preferences: UpdatePreferences): void {
    const channelChanged = preferences.channel !== this.channel;
    const autoChanged = preferences.autoUpdate !== this.autoUpdate;
    this.channel = preferences.channel;
    this.autoUpdate = preferences.autoUpdate;
    if (channelChanged && !['health-check', 'restart-required', 'restarting', 'rolled-back'].includes(this.phase)) {
      this.manifest = null;
      this.readyDownload = undefined;
      this.availableVersion = undefined;
      this.releaseTag = undefined;
      this.artifactName = undefined;
      this.artifactPath = undefined;
      this.rolloutBucketValue = undefined;
      this.rolloutPercentValue = undefined;
      this.persisted.lastFeed = undefined;
      this.phase = 'idle';
      this.message = `Update channel set to ${this.channel}.`;
      this.deferredAuto = false;
      this.clearAutoTimer();
      void this.persist().catch(() => undefined);
      this.emit();
      return;
    }
    if (!this.autoUpdate) {
      this.deferredAuto = false;
      this.clearAutoTimer();
    } else if (
      autoChanged &&
      !this.sessionActive &&
      this.manifest &&
      ['available', 'blocked'].includes(this.phase)
    ) {
      this.scheduleAutoInstall();
    }
    if (channelChanged || autoChanged) {
      this.message = `Update channel ${this.channel}; auto-update ${this.autoUpdate ? 'on' : 'off'}.`;
      this.emit();
    }
  }

  setSessionActive(active: boolean): void {
    if (this.sessionActive === active) return;
    this.sessionActive = active;
    if (active) {
      this.emit();
      return;
    }
    if (
      this.deferredAuto &&
      this.autoUpdate &&
      this.manifest &&
      ['available', 'blocked'].includes(this.phase)
    ) {
      this.scheduleAutoInstall();
      this.emit();
      return;
    }
    if (this.phase === 'blocked' && this.message.startsWith('Update paused while a session is active')) {
      this.message = 'Session ended; the update is ready to install.';
      this.emit();
      return;
    }
    this.emit();
  }

  async initialize(): Promise<{ relaunching: boolean }> {
    await mkdir(this.userDataDir, { recursive: true });
    await this.ensurePersisted();
    const pending = this.persisted.pendingUpdate;
    if (pending && this.targetPath && pending.targetPath === this.targetPath && pending.version === this.currentVersion) {
      if (pending.attempts >= this.maxHealthAttempts) {
        const relaunching = await this.completeRollback(
          'post-update health check failed repeatedly',
          pending,
          true
        );
        return { relaunching };
      }
      pending.attempts += 1;
      await this.persist();
      this.phase = 'health-check';
      this.healthStartAt = this.now();
      this.windowLoaded = false;
      this.rendererReady = false;
      this.message = `Post-update health check for ${this.currentVersion} (attempt ${pending.attempts}/${this.maxHealthAttempts})…`;
      this.emit();
      this.healthTimer = setTimeout(() => {
        void this.failHealthCheck('post-update health check timed out');
      }, this.healthTimeoutMs);
      this.healthMinTimer = setTimeout(() => {
        this.healthMinTimer = null;
        this.checkHealthComplete();
      }, this.healthMinUptimeMs);
      return { relaunching: false };
    }
    if (pending && this.targetPath && pending.targetPath === this.targetPath && pending.version !== this.currentVersion) {
      this.phase = 'idle';
      this.message = `Update ${pending.version} is pending; run the installed version to finish its health check.`;
      this.emit();
      return { relaunching: false };
    }
    this.phase = 'idle';
    this.message = `Updates are idle on ${this.channel}.`;
    this.emit();
    return { relaunching: false };
  }

  markWindowLoaded(): void {
    this.windowLoaded = true;
    this.checkHealthComplete();
  }

  markRendererReady(): void {
    this.rendererReady = true;
    this.checkHealthComplete();
  }

  markWindowLoadFailed(reason: string): void {
    if (this.phase !== 'health-check') return;
    void this.failHealthCheck(reason);
  }

  async runAutoUpdate(): Promise<UpdateState> {
    if (!this.autoUpdate) return this.getState();
    if (['health-check', 'restart-required', 'restarting', 'rolled-back', 'healthy'].includes(this.phase)) {
      return this.getState();
    }
    const state = await this.checkForUpdates();
    if (state.phase === 'available' && this.autoUpdate) {
      this.deferredAuto = true;
      if (this.sessionActive) {
        this.phase = 'blocked';
        this.message = `Update ${state.availableVersion ?? ''} is available; it will install after the current session ends.`;
        this.emit();
      } else {
        this.scheduleAutoInstall();
      }
    }
    return this.getState();
  }

  async checkForUpdates(): Promise<UpdateState> {
    if (['health-check', 'restart-required', 'restarting', 'rolled-back'].includes(this.phase)) {
      return this.getState();
    }
    this.manifest = null;
    this.readyDownload = undefined;
    this.availableVersion = undefined;
    this.releaseTag = undefined;
    this.artifactName = undefined;
    this.artifactPath = undefined;
    this.rolloutBucketValue = undefined;
    this.rolloutPercentValue = undefined;
    this.phase = 'checking';
    this.message = `Checking the ${this.channel} channel for updates…`;
    this.emit();
    const checkedAt = new Date(this.now()).toISOString();
    try {
      const response = await this.fetchImpl(`${this.feedBaseUrl}/${this.channel}.json`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000)
      });
      if (response.status === 404) {
        this.persisted.lastCheckedAt = checkedAt;
        await this.persist();
        this.phase = 'up-to-date';
        this.message = `No ${this.channel} update feed is published yet.`;
        this.emit();
        return this.getState();
      }
      if (!response.ok) throw new Error(`feed returned HTTP ${response.status}`);
      const raw: unknown = await response.json();
      const parsed = updateManifestSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`invalid manifest (${parsed.error.issues[0]?.message ?? 'schema error'})`);
      }
      const manifest = parsed.data as UpdateManifest;
      if (manifest.channel !== this.channel) {
        throw new Error(`manifest channel ${manifest.channel} does not match ${this.channel}`);
      }
      this.verifyManifestSignature(manifest);
      this.persisted.lastCheckedAt = checkedAt;
      this.persisted.lastFeed = {
        channel: manifest.channel,
        version: manifest.version,
        tag: manifest.tag,
        publishedAt: manifest.publishedAt,
        notes: manifest.notes
      };
      this.rolloutBucketValue = rolloutBucket(this.installId, manifest.channel, manifest.version);
      this.rolloutPercentValue = manifest.rolloutPercent;
      if (manifest.version === this.currentVersion && !manifest.rollback) {
        await this.persist();
        this.phase = 'up-to-date';
        this.message = `Lumen ${this.currentVersion} is up to date on ${this.channel}.`;
        this.emit();
        return this.getState();
      }
      if (!isManifestUpdateCandidate(this.currentVersion, manifest)) {
        await this.persist();
        this.phase = 'up-to-date';
        this.availableVersion = manifest.version;
        this.message = `Lumen ${this.currentVersion} is up to date on ${this.channel} (feed: ${manifest.version}).`;
        this.emit();
        return this.getState();
      }
      if (!isRolloutEligible(this.installId, manifest)) {
        await this.persist();
        this.phase = 'up-to-date';
        this.availableVersion = manifest.version;
        this.releaseTag = manifest.tag;
        this.message = `Update ${manifest.version} is rolling out to ${manifest.rolloutPercent}% of ${this.channel} installs (this install is in bucket ${this.rolloutBucketValue}%).`;
        this.emit();
        return this.getState();
      }
      const kind = this.targetPath ? 'appimage' : 'deb';
      const artifact = selectUpdateArtifact(manifest, kind, this.arch);
      if (!artifact) throw new Error(`manifest has no ${kind} artifact for ${this.arch}`);
      this.manifest = manifest;
      this.artifactName = artifact.name;
      this.availableVersion = manifest.version;
      this.releaseTag = manifest.tag;
      this.phase = 'available';
      this.message = manifest.rollback
        ? `Rollback update ${manifest.version} is available on ${this.channel}.`
        : `Update ${manifest.version} is available on ${this.channel}.`;
      if (this.sessionActive) {
        this.message += ' Installation pauses while a session is active.';
      }
      await this.persist();
      this.emit();
      return this.getState();
    } catch (error) {
      this.persisted.lastCheckedAt = checkedAt;
      this.phase = 'error';
      this.message = `Update check failed: ${errorMessage(error)}`;
      await this.persist().catch(() => undefined);
      this.emit();
      return this.getState();
    }
  }

  async installAvailable(auto = false): Promise<UpdateState> {
    if (auto) this.deferredAuto = true;
    if (['health-check', 'restart-required', 'restarting', 'rolled-back'].includes(this.phase)) {
      return this.getState();
    }
    const manifest = this.manifest;
    if (!manifest) {
      this.phase = 'error';
      this.message = 'Check for updates before installing.';
      this.emit();
      return this.getState();
    }
    if (!['available', 'blocked'].includes(this.phase)) return this.getState();
    if (this.sessionActive) {
      this.phase = 'blocked';
      this.deferredAuto = auto || this.deferredAuto;
      this.message = `Update paused while a session is active.${
        this.autoUpdate && this.deferredAuto ? ' It will install when the session ends.' : ''
      }`;
      this.emit();
      return this.getState();
    }

    let artifact = selectUpdateArtifact(manifest, this.targetPath ? 'appimage' : 'deb', this.arch);
    if (!artifact) {
      this.phase = 'error';
      this.message = `No matching artifact for ${this.arch}.`;
      this.emit();
      return this.getState();
    }

    let downloadedPath: string | null = null;
    if (
      this.readyDownload &&
      this.readyDownload.manifest.version === manifest.version &&
      this.readyDownload.manifest.channel === manifest.channel &&
      existsSync(this.readyDownload.filePath)
    ) {
      downloadedPath = this.readyDownload.filePath;
      artifact = this.readyDownload.artifact;
    }

    if (!downloadedPath) {
      this.phase = 'downloading';
      this.message = `Downloading ${artifact.name}…`;
      this.emit();
      await mkdir(this.updatesDir, { recursive: true });
      const tempPath = path.join(this.updatesDir, `${artifact.name}.download-${randomUUID()}`);
      try {
        const response = await this.fetchImpl(artifact.url, {
          signal: AbortSignal.timeout(180_000)
        });
        if (!response.ok) throw new Error(`download returned HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== artifact.size) {
          throw new Error(`size mismatch (got ${bytes.length}, expected ${artifact.size})`);
        }
        this.phase = 'verifying';
        this.message = `Verifying ${artifact.name} checksum and signature…`;
        this.emit();
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const sha512 = createHash('sha512').update(bytes).digest('hex');
        if (sha256 !== artifact.sha256) throw new Error('SHA-256 checksum mismatch');
        if (sha512 !== artifact.sha512) throw new Error('SHA-512 checksum mismatch');
        if (!this.verifyEd25519(bytes, artifact.signature, manifest.artifactPublicKeyPem)) {
          throw new Error('artifact signature verification failed');
        }
        await writeFile(tempPath, bytes);
        downloadedPath = tempPath;
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        this.phase = 'error';
        this.message = `Update download failed: ${errorMessage(error)}`;
        this.emit();
        return this.getState();
      }
    }

    if (this.sessionActive) {
      this.readyDownload = { filePath: downloadedPath, artifact, manifest };
      this.phase = 'blocked';
      this.deferredAuto = this.deferredAuto || auto;
      this.message = `Update ${manifest.version} downloaded and verified; waiting for the current session to end.`;
      this.emit();
      return this.getState();
    }

    try {
      if (this.targetPath) {
        await this.applyAppImage(downloadedPath, artifact.name, manifest);
      } else {
        await mkdir(this.updatesDir, { recursive: true });
        const finalPath = path.join(this.updatesDir, artifact.name);
        await unlink(finalPath).catch(() => undefined);
        await copyFile(downloadedPath, finalPath);
        await unlink(downloadedPath).catch(() => undefined);
        this.readyDownload = undefined;
        this.artifactPath = finalPath;
        this.recordHistory({
          version: manifest.version,
          channel: manifest.channel,
          action: 'downloaded'
        });
        this.phase = 'downloaded';
        this.message = `Update ${manifest.version} downloaded and verified (${artifact.name}); install it with your package manager.`;
        await this.persist().catch(() => undefined);
        this.emit();
      }
    } catch (error) {
      if (downloadedPath && downloadedPath !== this.readyDownload?.filePath) {
        await unlink(downloadedPath).catch(() => undefined);
      }
      this.phase = 'error';
      this.message = `Could not install update: ${errorMessage(error)}`;
      this.emit();
    }
    return this.getState();
  }

  async manualRollback(): Promise<UpdateState> {
    if (['checking', 'downloading', 'verifying'].includes(this.phase)) return this.getState();
    if (this.sessionActive) {
      this.message = 'Rollback paused while a session is active. Try again after the session ends.';
      this.emit();
      return this.getState();
    }
    const target = this.targetPath;
    if (!target) {
      this.message = 'Rollback is only available for AppImage installs.';
      this.emit();
      return this.getState();
    }
    const pending = this.persisted.pendingUpdate;
    const backupPath = pending?.previousPath ?? `${target}.previous`;
    if (!existsSync(backupPath)) {
      this.message = 'No previous release is available to roll back to.';
      this.emit();
      return this.getState();
    }
    const previousVersion =
      pending?.previousVersion ?? this.persisted.lastUpdate?.previousVersion ?? 'previous';
    const fromVersion =
      pending?.version ?? this.persisted.lastUpdate?.version ?? this.currentVersion;
    try {
      const temp = `${target}.rollback-${randomUUID()}`;
      await copyFile(backupPath, temp);
      await chmod(temp, 0o755);
      await rename(temp, target);
      await unlink(backupPath).catch(() => undefined);
    } catch (error) {
      this.phase = 'error';
      this.message = `Rollback failed: ${errorMessage(error)}`;
      this.emit();
      return this.getState();
    }
    this.clearHealthTimers();
    this.persisted.pendingUpdate = undefined;
    this.persisted.lastUpdate = undefined;
    this.persisted.lastRollback = {
      from: fromVersion,
      to: previousVersion,
      at: new Date(this.now()).toISOString(),
      reason: 'manual rollback'
    };
    this.recordHistory({
      version: fromVersion,
      previousVersion,
      channel: pending?.channel ?? this.currentFeed()?.channel ?? this.channel,
      action: 'rolled-back',
      reason: 'manual rollback'
    });
    await this.persist().catch(() => undefined);
    this.readyDownload = undefined;
    this.phase = 'rolled-back';
    this.message = `Rolled back from ${fromVersion} to ${previousVersion}. Restart Lumen to run the previous version.`;
    this.emit();
    return this.getState();
  }

  restartApp(): { ok: boolean; detail: string } {
    if (!this.targetPath) {
      return { ok: false, detail: 'Restart is only available for AppImage installs.' };
    }
    if (
      !['restart-required', 'rolled-back'].includes(this.phase) &&
      !this.persisted.pendingUpdate
    ) {
      return { ok: false, detail: 'There is no installed update waiting for a restart.' };
    }
    if (!this.relaunch) return { ok: false, detail: 'Restart is unavailable.' };
    this.phase = 'restarting';
    this.message = 'Restarting Lumen…';
    this.emit();
    this.relaunch(this.targetPath);
    return { ok: true, detail: `Restarting ${this.targetPath}.` };
  }

  dispose(): void {
    this.clearHealthTimers();
    this.clearAutoTimer();
  }

  private async applyAppImage(
    downloadedPath: string,
    artifactName: string,
    manifest: UpdateManifest
  ): Promise<void> {
    const target = this.targetPath;
    if (!target) throw new Error('No AppImage target path is available.');
    if (!existsSync(target)) throw new Error(`AppImage target does not exist: ${target}`);
    await mkdir(path.dirname(target), { recursive: true });
    const backupPath = `${target}.previous`;
    await copyFile(target, backupPath);
    const stagedPath = path.join(
      path.dirname(target),
      `.${path.basename(target)}.update-${randomUUID()}`
    );
    await copyFile(downloadedPath, stagedPath);
    await chmod(stagedPath, 0o755);
    await rename(stagedPath, target);
    await unlink(downloadedPath).catch(() => undefined);
    this.readyDownload = undefined;
    const pending: PendingUpdate = {
      version: manifest.version,
      previousVersion: this.currentVersion,
      previousPath: backupPath,
      targetPath: target,
      channel: manifest.channel,
      tag: manifest.tag,
      attempts: 0,
      installedAt: new Date(this.now()).toISOString()
    };
    this.persisted.pendingUpdate = pending;
    this.persisted.lastUpdate = undefined;
    this.recordHistory({
      version: manifest.version,
      previousVersion: this.currentVersion,
      channel: manifest.channel,
      action: 'installed'
    });
    await this.persist();
    this.artifactName = artifactName;
    this.artifactPath = target;
    this.phase = 'restart-required';
    this.message = `Update ${manifest.version} installed (${artifactName}). Restart Lumen to finish; the previous version stays available for rollback if the update fails its health check.`;
    this.emit();
  }

  private async completeRollback(
    reason: string,
    pending: PendingUpdate,
    relaunch: boolean
  ): Promise<boolean> {
    this.clearHealthTimers();
    const target = pending.targetPath;
    try {
      if (!existsSync(pending.previousPath)) {
        throw new Error('previous release backup is missing');
      }
      const temp = `${target}.rollback-${randomUUID()}`;
      await copyFile(pending.previousPath, temp);
      await chmod(temp, 0o755);
      await rename(temp, target);
      await unlink(pending.previousPath).catch(() => undefined);
    } catch (error) {
      this.phase = 'error';
      this.message = `Rollback failed: ${errorMessage(error)}`;
      this.emit();
      return false;
    }
    this.persisted.pendingUpdate = undefined;
    this.persisted.lastUpdate = undefined;
    this.persisted.lastRollback = {
      from: pending.version,
      to: pending.previousVersion,
      at: new Date(this.now()).toISOString(),
      reason
    };
    this.recordHistory({
      version: pending.version,
      previousVersion: pending.previousVersion,
      channel: pending.channel,
      action: 'rolled-back',
      reason
    });
    await this.persist().catch(() => undefined);
    this.readyDownload = undefined;
    this.phase = 'rolled-back';
    this.message = `Rolled back from ${pending.version} to ${pending.previousVersion} (${reason}).`;
    this.healthStartAt = null;
    this.emit();
    if (relaunch) this.relaunch?.(target);
    return true;
  }

  private async failHealthCheck(reason: string): Promise<void> {
    if (this.phase !== 'health-check') return;
    this.clearHealthTimers();
    const pending = this.persisted.pendingUpdate;
    if (!pending) {
      this.phase = 'error';
      this.message = `Health check failed: ${reason}`;
      this.emit();
      return;
    }
    await this.completeRollback(reason, pending, true);
  }

  private checkHealthComplete(): void {
    if (this.phase !== 'health-check' || this.healthStartAt === null) return;
    const elapsed = this.now() - this.healthStartAt;
    if (elapsed < this.healthMinUptimeMs) {
      if (!this.healthMinTimer) {
        this.healthMinTimer = setTimeout(() => {
          this.healthMinTimer = null;
          this.checkHealthComplete();
        }, Math.max(1, this.healthMinUptimeMs - elapsed));
        this.healthMinTimer.unref?.();
      }
      return;
    }
    if (!this.windowLoaded || !this.rendererReady) return;
    void this.completeHealth();
  }

  private async completeHealth(): Promise<void> {
    if (this.phase !== 'health-check') return;
    const pending = this.persisted.pendingUpdate;
    this.clearHealthTimers();
    if (!pending) {
      this.phase = 'healthy';
      this.message = 'Update health check passed.';
      this.emit();
      return;
    }
    this.persisted.pendingUpdate = undefined;
    this.persisted.lastUpdate = {
      version: pending.version,
      previousVersion: pending.previousVersion,
      installedAt: pending.installedAt,
      healthyAt: new Date(this.now()).toISOString()
    };
    this.recordHistory({
      version: pending.version,
      previousVersion: pending.previousVersion,
      channel: pending.channel,
      action: 'healthy'
    });
    await this.persist().catch(() => undefined);
    this.healthStartAt = null;
    this.phase = 'healthy';
    this.message = `Lumen ${this.currentVersion} passed its post-update health check. The update is active; rollback is available.`;
    this.emit();
  }

  private scheduleAutoInstall(): void {
    this.clearAutoTimer();
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      if (!this.autoUpdate) return;
      if (this.sessionActive) {
        this.deferredAuto = true;
        if (this.phase === 'available') {
          this.phase = 'blocked';
          this.message = 'Update is ready; it will install after the current session ends.';
          this.emit();
        }
        return;
      }
      void this.installAvailable(true).catch(() => undefined);
    }, this.autoInstallDelayMs);
    this.autoTimer.unref?.();
  }

  private clearAutoTimer(): void {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
  }

  private clearHealthTimers(): void {
    if (this.healthTimer) {
      clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.healthMinTimer) {
      clearTimeout(this.healthMinTimer);
      this.healthMinTimer = null;
    }
  }

  private ensurePersisted(): Promise<void> {
    return (async () => {
      try {
        const raw = await readFile(this.stateFile, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedUpdateState>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.installId !== 'string' || !parsed.installId) {
          throw new Error('invalid update state');
        }
        let lastFeed = normalizeLastFeed(parsed.lastFeed);
        if (lastFeed && lastFeed.channel !== this.channel) lastFeed = undefined;
        this.persisted = {
          schemaVersion: 1,
          installId: parsed.installId,
          lastCheckedAt: parsed.lastCheckedAt,
          lastFeed,
          history: normalizeHistory(parsed.history),
          lastUpdate: parsed.lastUpdate,
          lastRollback: parsed.lastRollback,
          pendingUpdate: parsed.pendingUpdate
        };
        this.installId = parsed.installId;
      } catch {
        this.persisted = { schemaVersion: 1, installId: randomUUID(), history: [] };
        this.installId = this.persisted.installId;
        await this.persist();
      }
    })();
  }

  private async persist(): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true });
    await writeFile(this.stateFile, `${JSON.stringify(this.persisted, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    try {
      await chmod(this.stateFile, 0o600);
    } catch {
      // Best effort.
    }
  }

  private verifyEd25519(data: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
    try {
      return verify(null, data, publicKeyPem, Buffer.from(signatureBase64, 'base64'));
    } catch {
      return false;
    }
  }

  private verifyManifestSignature(manifest: UpdateManifest): void {
    if (manifest.manifestSignature.algorithm !== 'ed25519') {
      throw new Error('unsupported manifest signature algorithm');
    }
    const key = this.pinnedPublicKeyPem ?? manifest.manifestSignature.publicKeyPem;
    const payload = Buffer.from(manifestSigningPayload(manifest), 'utf8');
    if (!this.verifyEd25519(payload, manifest.manifestSignature.signature, key)) {
      throw new Error('manifest signature verification failed');
    }
  }
}
