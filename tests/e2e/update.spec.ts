import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test';

interface ArtifactLike {
  name: string;
  kind: 'appimage' | 'deb';
  arch: string;
  url: string;
  size: number;
  sha256: string;
  sha512: string;
  signature: string;
}

interface ManifestLike {
  schemaVersion: 1;
  channel: 'stable' | 'beta';
  version: string;
  tag: string;
  publishedAt: string;
  rolloutPercent: number;
  rollback: boolean;
  notes: string;
  artifactPublicKeyPem: string;
  artifactKeyId: string;
  artifacts: ArtifactLike[];
  manifestSignature?: {
    algorithm: 'ed25519';
    keyId: string;
    publicKeyPem: string;
    signature: string;
  };
}

function manifestPayload(manifest: ManifestLike): string {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    channel: manifest.channel,
    version: manifest.version,
    tag: manifest.tag,
    publishedAt: manifest.publishedAt,
    rolloutPercent: manifest.rolloutPercent,
    rollback: manifest.rollback,
    notes: manifest.notes,
    artifactPublicKeyPem: manifest.artifactPublicKeyPem,
    artifactKeyId: manifest.artifactKeyId,
    artifacts: manifest.artifacts.map((artifact) => ({
      name: artifact.name,
      kind: artifact.kind,
      arch: artifact.arch,
      url: artifact.url,
      size: artifact.size,
      sha256: artifact.sha256,
      sha512: artifact.sha512,
      signature: artifact.signature
    }))
  });
}

const appVersion = (
  JSON.parse(readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
    version: string;
  }
).version;
const appMajor = Number.parseInt(appVersion.split('.')[0] ?? '0', 10);
const updatedVersion = `${Number.isFinite(appMajor) ? appMajor + 1 : 1}.0.0`;

let server: Server;
let app: ElectronApplication;
let page: Page;
let feedBaseUrl = '';
let targetPath = '';
let artifactPath = '';
let originalBytes: Buffer;
let artifactBytes: Buffer;

test.describe.serial('Lumen signed updates', () => {
  test.beforeAll(async () => {
    originalBytes = Buffer.from(`#!/bin/sh\necho "original Lumen ${appVersion}"\n`);
    artifactBytes = Buffer.from(`#!/bin/sh\necho "updated Lumen ${updatedVersion}"\n`);
    const workDir = mkdtempSync(path.join(tmpdir(), 'lumen-update-e2e-'));
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lumen-update-user-'));
    targetPath = path.join(workDir, 'Lumen-x86_64.AppImage');
    writeFileSync(targetPath, originalBytes, { mode: 0o755 });

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = String(publicKey.export({ type: 'spki', format: 'pem' }));
    const keyId = `sha256:${createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex')
      .slice(0, 16)}`;
    const sha256 = createHash('sha256').update(artifactBytes).digest('hex');
    const sha512 = createHash('sha512').update(artifactBytes).digest('hex');
    const artifactName = 'Lumen-x86_64.AppImage';

    let manifest: ManifestLike | null = null;
    server = createServer((request, response) => {
      if (request.url === '/updates/stable.json' && manifest) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(manifest));
        return;
      }
      if (request.url === `/artifacts/${artifactName}`) {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': artifactBytes.length
        });
        response.end(artifactBytes);
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('update test server has no port');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    feedBaseUrl = `${baseUrl}/updates`;

    const base: ManifestLike = {
      schemaVersion: 1,
      channel: 'stable',
      version: updatedVersion,
      tag: `v${updatedVersion}`,
      publishedAt: new Date().toISOString(),
      rolloutPercent: 100,
      rollback: false,
      notes: 'Signed auto-update e2e test',
      artifactPublicKeyPem: publicKeyPem,
      artifactKeyId: keyId,
      artifacts: [
        {
          name: artifactName,
          kind: 'appimage',
          arch: 'x64',
          url: `${baseUrl}/artifacts/${artifactName}`,
          size: artifactBytes.length,
          sha256,
          sha512,
          signature: sign(null, artifactBytes, privateKey).toString('base64')
        }
      ]
    };
    manifest = {
      ...base,
      manifestSignature: {
        algorithm: 'ed25519',
        keyId,
        publicKeyPem,
        signature: sign(null, Buffer.from(manifestPayload(base), 'utf8'), privateKey).toString(
          'base64'
        )
      }
    };

    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'fixture',
        LUMEN_DRIVER: 'fixture',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        LUMEN_UPDATE_DISABLED: '1',
        LUMEN_UPDATE_FEED_BASE: feedBaseUrl,
        LUMEN_UPDATE_TARGET: targetPath,
        LUMEN_UPDATE_NO_RELAUNCH: '1',
        LUMEN_USER_DATA_DIR: userDataDir,
        GEMINI_API_KEY: ''
      }
    });
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
    await page.getByTestId('app-mode-lab').click();
    await expect(page.getByTestId('show-me')).toBeVisible();
    artifactPath = `${targetPath}.previous`;
  });

  test.afterAll(async () => {
    await app?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('checks a signed manifest, pauses during a session, installs, and rolls back', async () => {
    test.setTimeout(90_000);
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-tab-updates').click();
    await expect(page.getByTestId('update-status')).toContainText('Idle');
    await page.getByTestId('update-check').click();
    await expect(page.getByTestId('update-status')).toContainText('Update available', {
      timeout: 15_000
    });
    await expect(page.getByTestId('update-message')).toContainText(
      `Update ${updatedVersion} is available`
    );
    await expect(page.getByTestId('update-status')).toContainText('rollout 100%');
    expect(readFileSync(targetPath)).toEqual(originalBytes);

    await page.getByTestId('nav-session').click();
    await page.getByTestId('app-mode-product').click();
    await expect(page.getByTestId('updates-indicator')).toBeVisible();
    await expect(page.getByTestId('updates-indicator')).toContainText(`v${updatedVersion}`);
    await expect(page.getByTestId('updates-banner')).toBeVisible();
    await page.getByTestId('updates-banner-whats-new').click();
    await expect(page.getByTestId('updates-center')).toBeVisible();
    await expect(page.getByTestId('updates-center-status')).toContainText('Update available');
    await expect(page.getByTestId('updates-center-whats-new')).toContainText(
      'Signed auto-update e2e test'
    );
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('updates-center')).toHaveCount(0);
    await page.getByTestId('updates-banner-dismiss').click();
    await expect(page.getByTestId('updates-banner')).toHaveCount(0);
    await expect(page.getByTestId('updates-indicator')).toBeVisible();
    await page.getByTestId('updates-indicator').click();
    await expect(page.getByTestId('updates-center')).toBeVisible();
    await page.getByTestId('updates-center-close').click();
    await expect(page.getByTestId('updates-center')).toHaveCount(0);
    await page.getByTestId('app-mode-lab').click();
    await expect(page.getByTestId('updates-indicator')).toHaveCount(0);
    await expect(page.getByTestId('updates-banner')).toHaveCount(0);

    await page.getByTestId('nav-session').click();
    await page.getByTestId('show-me').click();
    await expect(page.getByTestId('status')).toHaveText('executing…', { timeout: 10_000 });
    await page.waitForTimeout(250);
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('update-install').click();
    await expect(page.getByTestId('update-message')).toContainText(
      'Update paused while a session is active',
      { timeout: 10_000 }
    );
    expect(readFileSync(targetPath)).toEqual(originalBytes);
    await expect(page.getByTestId('status')).toHaveText('done', { timeout: 10_000 });
    await expect(page.getByTestId('update-message')).toContainText(
      'Session ended; the update is ready to install',
      { timeout: 10_000 }
    );

    await page.getByTestId('update-install').click();
    await expect(page.getByTestId('update-status')).toContainText('Restart required', {
      timeout: 20_000
    });
    await expect(page.getByTestId('update-message')).toContainText(
      `Update ${updatedVersion} installed`
    );
    expect(readFileSync(targetPath)).toEqual(artifactBytes);
    expect(existsSync(artifactPath)).toBe(true);
    expect(readFileSync(artifactPath)).toEqual(originalBytes);

    await page.getByTestId('update-rollback').click();
    await expect(page.getByTestId('update-status')).toContainText('Rolled back', {
      timeout: 15_000
    });
    await expect(page.getByTestId('update-message')).toContainText(
      `Rolled back from ${updatedVersion} to ${appVersion}`
    );
    await expect(page.getByTestId('update-status')).toContainText(
      `Last rollback: ${updatedVersion} → ${appVersion} (manual rollback)`
    );
    await expect(page.getByTestId('settings-whats-new')).toContainText(
      'Signed auto-update e2e test'
    );
    await expect(page.getByTestId('settings-update-history')).toContainText('Installed');
    await expect(page.getByTestId('settings-update-history')).toContainText('Rolled back');
    await expect(page.getByTestId('settings-update-history')).toContainText('manual rollback');
    expect(readFileSync(targetPath)).toEqual(originalBytes);
    expect(existsSync(artifactPath)).toBe(false);
  });

  test('installs and restarts with one click from the Updates center', async () => {
    test.setTimeout(90_000);
    const workDir = mkdtempSync(path.join(tmpdir(), 'lumen-update-oneclick-'));
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'lumen-update-oneclick-user-'));
    const oneClickTarget = path.join(workDir, 'Lumen-x86_64.AppImage');
    writeFileSync(oneClickTarget, originalBytes, { mode: 0o755 });
    const secondApp = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'fixture',
        LUMEN_DRIVER: 'fixture',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        LUMEN_UPDATE_DISABLED: '1',
        LUMEN_UPDATE_FEED_BASE: feedBaseUrl,
        LUMEN_UPDATE_TARGET: oneClickTarget,
        LUMEN_UPDATE_NO_RELAUNCH: '1',
        LUMEN_USER_DATA_DIR: userDataDir,
        GEMINI_API_KEY: ''
      }
    });
    try {
      const secondPage = await secondApp.firstWindow();
      await secondPage.waitForLoadState('domcontentloaded');
      await expect(secondPage.getByTestId('status')).toHaveText(/idle/i);
      await expect(secondPage.getByTestId('app-mode-product')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(secondPage.getByTestId('updates-indicator')).toBeVisible();
      await expect(secondPage.getByTestId('updates-banner')).toHaveCount(0);
      await secondPage.getByTestId('updates-indicator').click();
      await expect(secondPage.getByTestId('updates-center')).toBeVisible();
      await secondPage.getByTestId('updates-center-check').click();
      await expect(secondPage.getByTestId('updates-center-status')).toContainText(
        'Update available',
        { timeout: 15_000 }
      );
      await expect(secondPage.getByTestId('updates-center-whats-new')).toContainText(
        'Signed auto-update e2e test'
      );
      await secondPage.getByTestId('update-install-restart').click();
      await expect(secondPage.getByTestId('updates-center-status')).toContainText('Restarting', {
        timeout: 20_000
      });
      expect(readFileSync(oneClickTarget)).toEqual(artifactBytes);
      expect(existsSync(`${oneClickTarget}.previous`)).toBe(true);
      await expect(secondPage.getByTestId('updates-center-history')).toContainText('Installed');
    } finally {
      await secondApp.close();
    }
  });
});
