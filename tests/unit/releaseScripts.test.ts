import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifestSigningPayload } from '../../src/shared/updates';
import type { UpdateManifest } from '../../src/shared/types';

const script = path.resolve(process.cwd(), 'scripts/sign-release.mjs');

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  if (!('LUMEN_SIGNING_PRIVATE_KEY' in extra)) delete env.LUMEN_SIGNING_PRIVATE_KEY;
  return env;
}

function runSign(args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, [script, ...args], {
    env: cleanEnv(env),
    encoding: 'utf8'
  });
}

function keyIdForPem(publicKeyPem: string): string {
  const publicKey = createPublicKey(publicKeyPem);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return `sha256:${createHash('sha256').update(der).digest('hex').slice(0, 16)}`;
}

function verifySignature(data: Buffer, signature: string, publicKeyPem: string): boolean {
  return verify(null, data, publicKeyPem, Buffer.from(signature, 'base64'));
}

function writeArtifacts(dir: string): { appBytes: Buffer; debBytes: Buffer } {
  const appBytes = Buffer.from('fake-appimage-binary');
  const debBytes = Buffer.from('fake-deb-binary');
  writeFileSync(path.join(dir, 'Lumen-x86_64.AppImage'), appBytes);
  writeFileSync(path.join(dir, 'lumen_amd64.deb'), debBytes);
  return { appBytes, debBytes };
}

describe('release signing script', () => {
  it('signs artifacts, checksums, provenance, and a stable manifest with an ephemeral key', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-'));
    const { appBytes, debBytes } = writeArtifacts(dir);
    runSign([
      '--dir', dir,
      '--out', dir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.2.0',
      '--version', '0.2.0',
      '--channel', 'stable',
      '--rollout', '100',
      '--commit', 'abc123',
      '--workflow', 'Release',
      '--run-id', '42',
      '--run-attempt', '1'
    ]);

    for (const name of [
      'Lumen-x86_64.AppImage.sig',
      'lumen_amd64.deb.sig',
      'SHA256SUMS.txt',
      'SHA256SUMS.txt.sig',
      'provenance.json',
      'provenance.json.sig',
      'lumen-release-public.pem',
      'stable.json'
    ]) {
      expect(existsSync(path.join(dir, name)), name).toBe(true);
    }

    const manifest = JSON.parse(readFileSync(path.join(dir, 'stable.json'), 'utf8')) as UpdateManifest;
    expect(manifest.channel).toBe('stable');
    expect(manifest.version).toBe('0.2.0');
    expect(manifest.tag).toBe('v0.2.0');
    expect(manifest.rolloutPercent).toBe(100);
    expect(manifest.rollback).toBe(false);
    expect(manifest.artifacts.map((artifact) => artifact.name)).toEqual([
      'Lumen-x86_64.AppImage',
      'lumen_amd64.deb'
    ]);
    expect(
      verifySignature(
        Buffer.from(manifestSigningPayload(manifest), 'utf8'),
        manifest.manifestSignature.signature,
        manifest.manifestSignature.publicKeyPem
      )
    ).toBe(true);
    expect(manifest.artifactPublicKeyPem).toBe(manifest.manifestSignature.publicKeyPem);
    expect(manifest.artifactKeyId).toBe(manifest.manifestSignature.keyId);
    expect(manifest.artifactKeyId).toBe(keyIdForPem(manifest.artifactPublicKeyPem));

    const appArtifact = manifest.artifacts.find((artifact) => artifact.kind === 'appimage');
    const debArtifact = manifest.artifacts.find((artifact) => artifact.kind === 'deb');
    expect(appArtifact?.sha256).toBe(createHash('sha256').update(appBytes).digest('hex'));
    expect(debArtifact?.sha512).toBe(createHash('sha512').update(debBytes).digest('hex'));
    expect(appArtifact?.url).toBe(
      'https://github.com/Hocine123321/lumen-desktop/releases/download/v0.2.0/Lumen-x86_64.AppImage'
    );
    expect(
      verifySignature(appBytes, appArtifact?.signature ?? '', manifest.artifactPublicKeyPem)
    ).toBe(true);
    expect(
      verifySignature(debBytes, debArtifact?.signature ?? '', manifest.artifactPublicKeyPem)
    ).toBe(true);

    const sums = readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
    expect(sums).toEqual([
      `${appArtifact?.sha256}  Lumen-x86_64.AppImage`,
      `${debArtifact?.sha256}  lumen_amd64.deb`
    ]);
    expect(
      verifySignature(
        readFileSync(path.join(dir, 'SHA256SUMS.txt')),
        readFileSync(path.join(dir, 'SHA256SUMS.txt.sig'), 'utf8').trim(),
        manifest.artifactPublicKeyPem
      )
    ).toBe(true);

    const provenance = JSON.parse(readFileSync(path.join(dir, 'provenance.json'), 'utf8')) as {
      commit: string;
      workflow: string;
      runId: string;
      tag: string;
      signer: { source: string; keyId: string; publicKeyPem: string };
      artifacts: Array<{ name: string; signature: string }>;
    };
    expect(provenance.commit).toBe('abc123');
    expect(provenance.workflow).toBe('Release');
    expect(provenance.runId).toBe('42');
    expect(provenance.tag).toBe('v0.2.0');
    expect(provenance.signer.source).toBe('ephemeral');
    expect(provenance.signer.keyId).toBe(manifest.artifactKeyId);
    expect(
      verifySignature(
        readFileSync(path.join(dir, 'provenance.json')),
        readFileSync(path.join(dir, 'provenance.json.sig'), 'utf8').trim(),
        provenance.signer.publicKeyPem
      )
    ).toBe(true);
  });

  it('republishes an existing signed release as a beta rollback channel with a new rollout', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-source-'));
    const outDir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-channel-'));
    writeArtifacts(dir);
    runSign([
      '--dir', dir,
      '--out', dir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.2.0',
      '--version', '0.2.0',
      '--channel', 'stable'
    ]);
    const firstManifest = JSON.parse(readFileSync(path.join(dir, 'stable.json'), 'utf8')) as UpdateManifest;

    runSign([
      '--from-dir', dir,
      '--out', outDir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.2.0',
      '--channel', 'beta',
      '--rollout', '25',
      '--rollback',
      '--notes', 'rollback to 0.2.0'
    ]);

    const beta = JSON.parse(readFileSync(path.join(outDir, 'beta.json'), 'utf8')) as UpdateManifest;
    expect(beta.channel).toBe('beta');
    expect(beta.version).toBe('0.2.0');
    expect(beta.rolloutPercent).toBe(25);
    expect(beta.rollback).toBe(true);
    expect(beta.notes).toBe('rollback to 0.2.0');
    expect(beta.artifactPublicKeyPem).toBe(firstManifest.artifactPublicKeyPem);
    expect(beta.artifactKeyId).toBe(firstManifest.artifactKeyId);
    expect(
      verifySignature(
        Buffer.from(manifestSigningPayload(beta), 'utf8'),
        beta.manifestSignature.signature,
        beta.manifestSignature.publicKeyPem
      )
    ).toBe(true);
    const appArtifact = beta.artifacts.find((artifact) => artifact.kind === 'appimage');
    expect(
      verifySignature(
        readFileSync(path.join(dir, 'Lumen-x86_64.AppImage')),
        appArtifact?.signature ?? '',
        beta.artifactPublicKeyPem
      )
    ).toBe(true);
  });

  it('uses LUMEN_SIGNING_PRIVATE_KEY when a persistent Ed25519 key is configured', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-persistent-'));
    writeArtifacts(dir);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privateKeyPem = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const publicKeyPem = String(publicKey.export({ type: 'spki', format: 'pem' }));
    runSign(
      [
        '--dir', dir,
        '--out', dir,
        '--repo', 'Hocine123321/lumen-desktop',
        '--tag', 'v0.3.0',
        '--version', '0.3.0',
        '--channel', 'stable'
      ],
      { LUMEN_SIGNING_PRIVATE_KEY: privateKeyPem }
    );
    const manifest = JSON.parse(readFileSync(path.join(dir, 'stable.json'), 'utf8')) as UpdateManifest;
    const provenance = JSON.parse(readFileSync(path.join(dir, 'provenance.json'), 'utf8')) as {
      signer: { source: string };
    };
    expect(provenance.signer.source).toBe('secret');
    expect(manifest.artifactPublicKeyPem).toBe(publicKeyPem);
    expect(manifest.artifactKeyId).toBe(keyIdForPem(publicKeyPem));
    expect(manifest.manifestSignature.publicKeyPem).toBe(publicKeyPem);
  });

  it('reads release notes from a notes file and truncates them to 4000 characters', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-notes-'));
    const notesPath = path.join(dir, 'RELEASE_NOTES.md');
    writeArtifacts(dir);
    writeFileSync(notesPath, `${'A'.repeat(4500)}\n`);
    runSign([
      '--dir', dir,
      '--out', dir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.4.0',
      '--version', '0.4.0',
      '--channel', 'stable',
      '--notes-file', notesPath
    ]);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'stable.json'), 'utf8')) as UpdateManifest;
    const provenance = JSON.parse(readFileSync(path.join(dir, 'provenance.json'), 'utf8')) as {
      notes: string;
    };
    expect(manifest.notes).toHaveLength(4000);
    expect(manifest.notes).toBe('A'.repeat(4000));
    expect(provenance.notes).toBe(manifest.notes);
    expect(
      verifySignature(
        Buffer.from(manifestSigningPayload(manifest), 'utf8'),
        manifest.manifestSignature.signature,
        manifest.manifestSignature.publicKeyPem
      )
    ).toBe(true);
  });

  it('carries generated release notes forward when republishing a channel and allows overrides', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-carry-'));
    const outDir = mkdtempSync(path.join(tmpdir(), 'lumen-sign-carry-out-'));
    writeArtifacts(dir);
    runSign([
      '--dir', dir,
      '--out', dir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.5.0',
      '--version', '0.5.0',
      '--channel', 'stable',
      '--notes', "## What's changed\n\n- Added the Updates center (abc1234)"
    ]);

    runSign([
      '--from-dir', dir,
      '--out', outDir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.5.0',
      '--channel', 'beta',
      '--rollout', '50'
    ]);
    const beta = JSON.parse(readFileSync(path.join(outDir, 'beta.json'), 'utf8')) as UpdateManifest;
    expect(beta.notes).toContain('Added the Updates center (abc1234)');
    expect(
      verifySignature(
        Buffer.from(manifestSigningPayload(beta), 'utf8'),
        beta.manifestSignature.signature,
        beta.manifestSignature.publicKeyPem
      )
    ).toBe(true);

    runSign([
      '--from-dir', dir,
      '--out', outDir,
      '--repo', 'Hocine123321/lumen-desktop',
      '--tag', 'v0.5.0',
      '--channel', 'beta',
      '--rollout', '25',
      '--notes', 'manual override'
    ]);
    const overridden = JSON.parse(readFileSync(path.join(outDir, 'beta.json'), 'utf8')) as UpdateManifest;
    expect(overridden.notes).toBe('manual override');
  });
});
