import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UpdateManager } from '../../src/main/updateManager';
import { manifestSigningPayload } from '../../src/shared/updates';
import type { UpdateManifest, UpdatePhase } from '../../src/shared/types';

const managers: UpdateManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
});

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPhase(manager: UpdateManager, phase: UpdatePhase, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (manager.getState().phase === phase) return;
    await wait(10);
  }
  expect(manager.getState().phase).toBe(phase);
}

function fakeResponse(options: { json?: unknown; bytes?: Buffer; status?: number }): Response {
  const status = options.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => options.json,
    arrayBuffer: async () => {
      if (!options.bytes) return new ArrayBuffer(0);
      const view = new Uint8Array(options.bytes);
      return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
    },
    text: async () => (options.json === undefined ? '' : JSON.stringify(options.json))
  } as unknown as Response;
}

function buildFeed(options: {
  version?: string;
  currentVersion?: string;
  kind?: 'appimage' | 'deb';
  rolloutPercent?: number;
  rollback?: boolean;
  artifactBytes: Buffer;
  notes?: string;
  publishedAt?: string;
}): { manifest: UpdateManifest; artifactUrl: string } {
  const version = options.version ?? '0.2.0';
  const kind = options.kind ?? 'appimage';
  const name = kind === 'appimage' ? 'Lumen-x86_64.AppImage' : 'lumen_amd64.deb';
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = String(publicKey.export({ type: 'spki', format: 'pem' }));
  const keyId = `sha256:${createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex')
    .slice(0, 16)}`;
  const artifactUrl = `https://updates.test/artifacts/${name}`;
  const base = {
    schemaVersion: 1 as const,
    channel: 'stable' as const,
    version,
    tag: `v${version}`,
    publishedAt: options.publishedAt ?? '2026-01-01T00:00:00.000Z',
    rolloutPercent: options.rolloutPercent ?? 100,
    rollback: options.rollback ?? false,
    notes: options.notes ?? 'unit test feed',
    artifactPublicKeyPem: publicKeyPem,
    artifactKeyId: keyId,
    artifacts: [
      {
        name,
        kind,
        arch: 'x64',
        url: artifactUrl,
        size: options.artifactBytes.length,
        sha256: createHash('sha256').update(options.artifactBytes).digest('hex'),
        sha512: createHash('sha512').update(options.artifactBytes).digest('hex'),
        signature: sign(null, options.artifactBytes, privateKey).toString('base64')
      }
    ]
  };
  const manifest: UpdateManifest = {
    ...base,
    manifestSignature: {
      algorithm: 'ed25519',
      keyId,
      publicKeyPem,
      signature: sign(null, Buffer.from(manifestSigningPayload(base), 'utf8'), privateKey).toString(
        'base64'
      )
    }
  };
  return { manifest, artifactUrl };
}

function makeFetch(
  manifest: UpdateManifest,
  artifactBytes: Buffer,
  options: { manifestOverride?: UpdateManifest; badArtifactBytes?: Buffer } = {}
): typeof fetch {
  const payload = options.manifestOverride ?? manifest;
  const artifactUrl = manifest.artifacts[0].url;
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith(`/${manifest.channel}.json`)) {
      return fakeResponse({ json: payload });
    }
    if (url === artifactUrl) {
      return fakeResponse({ bytes: options.badArtifactBytes ?? artifactBytes });
    }
    return fakeResponse({ status: 404, bytes: Buffer.from('not found') });
  }) as unknown as typeof fetch;
}

interface Harness {
  manager: UpdateManager;
  userDataDir: string;
  targetPath: string;
  stateFile: string;
  manifest: UpdateManifest;
  artifactBytes: Buffer;
  originalBytes: Buffer;
  relaunched: string[];
  fetchImpl: typeof fetch;
}

function createHarness(
  options: {
    version?: string;
    currentVersion?: string;
    kind?: 'appimage' | 'deb';
    rolloutPercent?: number;
    rollback?: boolean;
    artifactBytes?: Buffer;
    badArtifactBytes?: Buffer;
    manifestOverride?: (manifest: UpdateManifest) => UpdateManifest;
    autoUpdate?: boolean;
    healthMinUptimeMs?: number;
    healthTimeoutMs?: number;
    notes?: string;
    publishedAt?: string;
  } = {}
): Harness {
  const root = mkdtempSync(path.join(tmpdir(), 'lumen-update-test-'));
  const userDataDir = path.join(root, 'userdata');
  mkdirSync(userDataDir, { recursive: true });
  const originalBytes = Buffer.from('original-appimage-bytes');
  const artifactBytes = options.artifactBytes ?? Buffer.from('updated-appimage-bytes');
  const targetPath = path.join(root, 'Lumen-x86_64.AppImage');
  writeFileSync(targetPath, originalBytes, { mode: 0o755 });
  const built = buildFeed({
    version: options.version,
    kind: options.kind,
    rolloutPercent: options.rolloutPercent,
    rollback: options.rollback,
    artifactBytes,
    notes: options.notes,
    publishedAt: options.publishedAt
  });
  const manifest = options.manifestOverride
    ? options.manifestOverride(JSON.parse(JSON.stringify(built.manifest)) as UpdateManifest)
    : built.manifest;
  const fetchImpl = makeFetch(built.manifest, artifactBytes, {
    manifestOverride: manifest,
    badArtifactBytes: options.badArtifactBytes
  });
  const relaunched: string[] = [];
  const manager = new UpdateManager({
    currentVersion: options.currentVersion ?? '0.1.0',
    userDataDir,
    feedBaseUrl: 'https://updates.test/feed',
    targetPath: options.kind === 'deb' ? null : targetPath,
    arch: 'x64',
    fetchImpl,
    relaunch: (executable) => relaunched.push(executable),
    healthMinUptimeMs: options.healthMinUptimeMs ?? 25,
    healthTimeoutMs: options.healthTimeoutMs ?? 300,
    autoInstallDelayMs: 10,
    autoUpdate: options.autoUpdate ?? true
  });
  managers.push(manager);
  return {
    manager,
    userDataDir,
    targetPath,
    stateFile: path.join(userDataDir, 'update-state.json'),
    manifest,
    artifactBytes,
    originalBytes,
    relaunched,
    fetchImpl
  };
}

describe('UpdateManager', () => {
  it('checks a signed manifest and exposes an available update', async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    const state = await harness.manager.checkForUpdates();
    expect(state.phase).toBe('available');
    expect(state.availableVersion).toBe('0.2.0');
    expect(state.releaseTag).toBe('v0.2.0');
    expect(state.artifactName).toBe('Lumen-x86_64.AppImage');
    expect(state.installSupported).toBe(true);
    expect(state.canRollback).toBe(false);
    expect(state.rolloutPercent).toBe(100);
    expect(readFileSync(harness.targetPath)).toEqual(harness.originalBytes);
  });

  it('respects rollout percentage and rollback manifests', async () => {
    const staged = createHarness({ rolloutPercent: 0 });
    await staged.manager.initialize();
    const stagedState = await staged.manager.checkForUpdates();
    expect(stagedState.phase).toBe('up-to-date');
    expect(stagedState.message).toContain('rolling out to 0%');

    const rollback = createHarness({
      version: '0.0.9',
      rolloutPercent: 0,
      rollback: true
    });
    await rollback.manager.initialize();
    const rollbackState = await rollback.manager.checkForUpdates();
    expect(rollbackState.phase).toBe('available');
    expect(rollbackState.availableVersion).toBe('0.0.9');
  });

  it('rejects a manifest with a bad signature', async () => {
    const harness = createHarness({
      manifestOverride: (manifest) => {
        manifest.manifestSignature.signature = Buffer.from('bad-signature').toString('base64');
        return manifest;
      }
    });
    await harness.manager.initialize();
    const state = await harness.manager.checkForUpdates();
    expect(state.phase).toBe('error');
    expect(state.message).toContain('signature verification failed');
  });

  it('does not replace the target when the checksum is wrong', async () => {
    const harness = createHarness({ badArtifactBytes: Buffer.alloc(22, 'x') });
    await harness.manager.initialize();
    await harness.manager.checkForUpdates();
    const state = await harness.manager.installAvailable();
    expect(state.phase).toBe('error');
    expect(state.message).toContain('SHA-256 checksum mismatch');
    expect(readFileSync(harness.targetPath)).toEqual(harness.originalBytes);
    expect(existsSync(`${harness.targetPath}.previous`)).toBe(false);
  });

  it('installs a verified AppImage with backup and rolls back manually', async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    await harness.manager.checkForUpdates();
    const installed = await harness.manager.installAvailable();
    expect(installed.phase).toBe('restart-required');
    expect(installed.requiresRestart).toBe(true);
    expect(installed.canRollback).toBe(true);
    expect(readFileSync(harness.targetPath)).toEqual(harness.artifactBytes);
    expect(existsSync(`${harness.targetPath}.previous`)).toBe(true);
    expect(readFileSync(`${harness.targetPath}.previous`)).toEqual(harness.originalBytes);
    const persisted = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as {
      pendingUpdate?: { version: string; previousVersion: string; attempts: number };
    };
    expect(persisted.pendingUpdate).toMatchObject({
      version: '0.2.0',
      previousVersion: '0.1.0',
      attempts: 0
    });

    const rolledBack = await harness.manager.manualRollback();
    expect(rolledBack.phase).toBe('rolled-back');
    expect(rolledBack.canRollback).toBe(false);
    expect(rolledBack.lastRollback).toMatchObject({ from: '0.2.0', to: '0.1.0' });
    expect(rolledBack.message).toContain('Rolled back from 0.2.0 to 0.1.0');
    expect(readFileSync(harness.targetPath)).toEqual(harness.originalBytes);
    expect(existsSync(`${harness.targetPath}.previous`)).toBe(false);
  });

  it('pauses installation while a session is active', async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    await harness.manager.checkForUpdates();
    harness.manager.setSessionActive(true);
    const blocked = await harness.manager.installAvailable();
    expect(blocked.phase).toBe('blocked');
    expect(blocked.blockedBySession).toBe(true);
    expect(blocked.message).toContain('Update paused while a session is active');
    expect(readFileSync(harness.targetPath)).toEqual(harness.originalBytes);

    harness.manager.setSessionActive(false);
    const installed = await harness.manager.installAvailable();
    expect(installed.phase).toBe('restart-required');
    expect(readFileSync(harness.targetPath)).toEqual(harness.artifactBytes);
  });

  it('auto-update waits for the session to end before installing', async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    harness.manager.setSessionActive(true);
    const checked = await harness.manager.runAutoUpdate();
    expect(checked.phase).toBe('blocked');
    expect(checked.blockedBySession).toBe(true);
    expect(readFileSync(harness.targetPath)).toEqual(harness.originalBytes);

    harness.manager.setSessionActive(false);
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && harness.manager.getState().phase !== 'restart-required') {
      await wait(10);
    }
    expect(harness.manager.getState().phase).toBe('restart-required');
    expect(readFileSync(harness.targetPath)).toEqual(harness.artifactBytes);
  });

  it('passes the post-update health check and keeps rollback available', async () => {
    const first = createHarness();
    await first.manager.initialize();
    await first.manager.checkForUpdates();
    await first.manager.installAvailable();

    const second = new UpdateManager({
      currentVersion: '0.2.0',
      userDataDir: first.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: first.targetPath,
      arch: 'x64',
      fetchImpl: first.fetchImpl,
      relaunch: (executable) => first.relaunched.push(executable),
      healthMinUptimeMs: 25,
      healthTimeoutMs: 400
    });
    managers.push(second);
    const init = await second.initialize();
    expect(init.relaunching).toBe(false);
    expect(second.getState().phase).toBe('health-check');
    second.markWindowLoaded();
    second.markRendererReady();
    await waitForPhase(second, 'healthy', 1000);
    const state = second.getState();
    expect(state.lastUpdate).toMatchObject({ version: '0.2.0', previousVersion: '0.1.0' });
    expect(state.lastUpdate?.healthyAt).toBeTruthy();
    expect(state.history[0]).toMatchObject({
      action: 'healthy',
      version: '0.2.0',
      previousVersion: '0.1.0'
    });
    expect(state.canRollback).toBe(true);
    expect(first.relaunched).toEqual([]);
  });

  it('rolls back and relaunches when the post-update health check times out', async () => {
    const first = createHarness();
    await first.manager.initialize();
    await first.manager.checkForUpdates();
    await first.manager.installAvailable();

    const second = new UpdateManager({
      currentVersion: '0.2.0',
      userDataDir: first.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: first.targetPath,
      arch: 'x64',
      fetchImpl: first.fetchImpl,
      relaunch: (executable) => first.relaunched.push(executable),
      healthMinUptimeMs: 500,
      healthTimeoutMs: 60
    });
    managers.push(second);
    const init = await second.initialize();
    expect(init.relaunching).toBe(false);
    await waitForPhase(second, 'rolled-back', 1000);
    const state = second.getState();
    expect(state.lastRollback?.reason).toContain('timed out');
    expect(readFileSync(first.targetPath)).toEqual(first.originalBytes);
    expect(first.relaunched).toEqual([first.targetPath]);
    expect(existsSync(`${first.targetPath}.previous`)).toBe(false);
  });

  it('rolls back immediately after repeated failed health-check starts', async () => {
    const first = createHarness();
    await first.manager.initialize();
    await first.manager.checkForUpdates();
    await first.manager.installAvailable();
    const persisted = JSON.parse(readFileSync(first.stateFile, 'utf8')) as {
      pendingUpdate?: { attempts: number };
    };
    if (persisted.pendingUpdate) persisted.pendingUpdate.attempts = 2;
    writeFileSync(first.stateFile, JSON.stringify(persisted, null, 2));

    const second = new UpdateManager({
      currentVersion: '0.2.0',
      userDataDir: first.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: first.targetPath,
      arch: 'x64',
      fetchImpl: first.fetchImpl,
      relaunch: (executable) => first.relaunched.push(executable),
      healthMinUptimeMs: 25,
      healthTimeoutMs: 400
    });
    managers.push(second);
    const init = await second.initialize();
    expect(init.relaunching).toBe(true);
    expect(second.getState().phase).toBe('rolled-back');
    expect(second.getState().lastRollback?.reason).toContain('failed repeatedly');
    expect(readFileSync(first.targetPath)).toEqual(first.originalBytes);
    expect(first.relaunched).toEqual([first.targetPath]);
  });

  it('downloads and verifies a deb when no AppImage target is available', async () => {
    const harness = createHarness({ kind: 'deb' });
    await harness.manager.initialize();
    const checked = await harness.manager.checkForUpdates();
    expect(checked.phase).toBe('available');
    expect(checked.installSupported).toBe(false);
    const installed = await harness.manager.installAvailable();
    expect(installed.phase).toBe('downloaded');
    expect(installed.requiresRestart).toBe(false);
    expect(installed.artifactPath).toBeTruthy();
    expect(readFileSync(installed.artifactPath ?? '')).toEqual(harness.artifactBytes);
    expect(installed.history[0]).toMatchObject({
      action: 'downloaded',
      version: '0.2.0',
      channel: 'stable'
    });
  });

  it('exposes signed release notes even when up to date or outside rollout', async () => {
    const upToDate = createHarness({
      currentVersion: '0.2.0',
      notes: '## What\'s changed\n\n- Added the Updates center (abc1234)',
      publishedAt: '2026-02-03T04:05:06.000Z'
    });
    await upToDate.manager.initialize();
    const state = await upToDate.manager.checkForUpdates();
    expect(state.phase).toBe('up-to-date');
    expect(state.latestVersion).toBe('0.2.0');
    expect(state.releaseTag).toBe('v0.2.0');
    expect(state.releasePublishedAt).toBe('2026-02-03T04:05:06.000Z');
    expect(state.releaseNotes).toContain('Added the Updates center');

    const staged = createHarness({ rolloutPercent: 0, notes: 'Staged notes' });
    await staged.manager.initialize();
    const stagedState = await staged.manager.checkForUpdates();
    expect(stagedState.phase).toBe('up-to-date');
    expect(stagedState.latestVersion).toBe('0.2.0');
    expect(stagedState.releaseNotes).toBe('Staged notes');
  });

  it('persists verified feed metadata across restarts and offline check failures', async () => {
    const first = createHarness({ notes: 'Persisted release notes' });
    await first.manager.initialize();
    await first.manager.checkForUpdates();
    expect(first.manager.getState().releaseNotes).toBe('Persisted release notes');
    const persisted = JSON.parse(readFileSync(first.stateFile, 'utf8')) as {
      lastFeed?: {
        channel: string;
        version: string;
        tag: string;
        publishedAt: string;
        notes: string;
      };
    };
    expect(persisted.lastFeed).toEqual({
      channel: 'stable',
      version: '0.2.0',
      tag: 'v0.2.0',
      publishedAt: '2026-01-01T00:00:00.000Z',
      notes: 'Persisted release notes'
    });

    const offlineFetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const offline = new UpdateManager({
      currentVersion: '0.1.0',
      userDataDir: first.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: first.targetPath,
      arch: 'x64',
      fetchImpl: offlineFetch,
      healthMinUptimeMs: 25,
      healthTimeoutMs: 300,
      autoInstallDelayMs: 10
    });
    managers.push(offline);
    await offline.initialize();
    expect(offline.getState().releaseNotes).toBe('Persisted release notes');
    expect(offline.getState().latestVersion).toBe('0.2.0');
    expect(offline.getState().releaseTag).toBe('v0.2.0');
    const failed = await offline.checkForUpdates();
    expect(failed.phase).toBe('error');
    expect(failed.releaseNotes).toBe('Persisted release notes');
    expect(failed.latestVersion).toBe('0.2.0');
  });

  it('keeps verified release notes when a later manifest fails signature verification', async () => {
    const harness = createHarness({ notes: 'Verified notes' });
    await harness.manager.initialize();
    await harness.manager.checkForUpdates();
    const badManifest = JSON.parse(JSON.stringify(harness.manifest)) as UpdateManifest;
    badManifest.notes = 'Unverified notes';
    badManifest.manifestSignature.signature = Buffer.from('bad-signature').toString('base64');
    const badFetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/stable.json')) return fakeResponse({ json: badManifest });
      return fakeResponse({ status: 404 });
    }) as unknown as typeof fetch;
    const second = new UpdateManager({
      currentVersion: '0.1.0',
      userDataDir: harness.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: harness.targetPath,
      arch: 'x64',
      fetchImpl: badFetch,
      healthMinUptimeMs: 25,
      healthTimeoutMs: 300,
      autoInstallDelayMs: 10
    });
    managers.push(second);
    await second.initialize();
    const state = await second.checkForUpdates();
    expect(state.phase).toBe('error');
    expect(state.message).toContain('signature verification failed');
    expect(state.releaseNotes).toBe('Verified notes');
    expect(state.latestVersion).toBe('0.2.0');
    const persisted = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as {
      lastFeed?: { notes: string };
    };
    expect(persisted.lastFeed?.notes).toBe('Verified notes');
  });

  it('records update history newest first and caps it at 20 entries', async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    const legacyEntries = Array.from({ length: 20 }, (_, index) => ({
      id: `old-${index}`,
      version: `0.0.${index + 1}`,
      channel: 'stable',
      action: 'healthy',
      at: '2025-12-01T00:00:00.000Z'
    }));
    const current = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as Record<string, unknown>;
    current.history = legacyEntries;
    writeFileSync(harness.stateFile, JSON.stringify(current, null, 2));
    const reloaded = new UpdateManager({
      currentVersion: '0.1.0',
      userDataDir: harness.userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: harness.targetPath,
      arch: 'x64',
      fetchImpl: harness.fetchImpl,
      healthMinUptimeMs: 25,
      healthTimeoutMs: 300,
      autoInstallDelayMs: 10
    });
    managers.push(reloaded);
    await reloaded.initialize();
    expect(reloaded.getState().history).toHaveLength(20);
    await reloaded.checkForUpdates();
    const installed = await reloaded.installAvailable();
    expect(installed.history).toHaveLength(20);
    expect(installed.history[0]).toMatchObject({
      action: 'installed',
      version: '0.2.0',
      previousVersion: '0.1.0',
      channel: 'stable'
    });
    expect(installed.history[19]?.id).toBe('old-18');
    const rolledBack = await reloaded.manualRollback();
    expect(rolledBack.history[0]).toMatchObject({
      action: 'rolled-back',
      version: '0.2.0',
      previousVersion: '0.1.0',
      reason: 'manual rollback'
    });
    expect(rolledBack.history[1]?.action).toBe('installed');
    expect(rolledBack.history).toHaveLength(20);
    const persisted = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as {
      history?: Array<{ action: string }>;
    };
    expect(persisted.history).toHaveLength(20);
    expect(persisted.history?.[0]?.action).toBe('rolled-back');
  });

  it('migrates older state files without history or feed metadata', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'lumen-update-legacy-'));
    const userDataDir = path.join(root, 'userdata');
    mkdirSync(userDataDir, { recursive: true });
    const stateFile = path.join(userDataDir, 'update-state.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 1,
        installId: 'legacy-install',
        lastCheckedAt: '2025-01-01T00:00:00.000Z'
      })
    );
    const manager = new UpdateManager({
      currentVersion: '0.1.0',
      userDataDir,
      feedBaseUrl: 'https://updates.test/feed',
      targetPath: null,
      arch: 'x64',
      fetchImpl: (async () =>
        fakeResponse({ status: 404, bytes: Buffer.from('not found') })) as unknown as typeof fetch,
      healthMinUptimeMs: 25,
      healthTimeoutMs: 300,
      autoInstallDelayMs: 10
    });
    managers.push(manager);
    await manager.initialize();
    const state = manager.getState();
    expect(state.history).toEqual([]);
    expect(state.releaseNotes).toBeUndefined();
    expect(state.latestVersion).toBeUndefined();
    await manager.checkForUpdates();
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      installId: string;
      history?: unknown[];
    };
    expect(persisted.installId).toBe('legacy-install');
    expect(persisted.history).toEqual([]);
  });

  it('clears persisted feed metadata when the channel changes', async () => {
    const harness = createHarness({ notes: 'Stable channel notes' });
    await harness.manager.initialize();
    await harness.manager.checkForUpdates();
    expect(harness.manager.getState().releaseNotes).toBe('Stable channel notes');
    harness.manager.setPreferences({ channel: 'beta', autoUpdate: true });
    const state = harness.manager.getState();
    expect(state.releaseNotes).toBeUndefined();
    expect(state.latestVersion).toBeUndefined();
    const deadline = Date.now() + 500;
    let persisted = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as {
      lastFeed?: unknown;
    };
    while (Date.now() < deadline && persisted.lastFeed !== undefined) {
      await wait(10);
      persisted = JSON.parse(readFileSync(harness.stateFile, 'utf8')) as {
        lastFeed?: unknown;
      };
    }
    expect(persisted.lastFeed).toBeUndefined();
  });
});
