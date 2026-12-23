import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  isManifestUpdateCandidate,
  isRolloutEligible,
  manifestSigningPayload,
  normalizeArch,
  rolloutBucket,
  selectUpdateArtifact
} from '../../src/shared/updates';
import type { UpdateArtifact, UpdateManifest } from '../../src/shared/types';

function makeManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  const artifact: UpdateArtifact = {
    name: 'Lumen-x86_64.AppImage',
    kind: 'appimage',
    arch: 'x64',
    url: 'https://github.com/Hocine123321/lumen-desktop/releases/download/v0.2.0/Lumen-x86_64.AppImage',
    size: 10,
    sha256: 'a'.repeat(64),
    sha512: 'b'.repeat(128),
    signature: 'sig'
  };
  return {
    schemaVersion: 1,
    channel: 'stable',
    version: '0.2.0',
    tag: 'v0.2.0',
    publishedAt: '2026-01-01T00:00:00.000Z',
    rolloutPercent: 100,
    rollback: false,
    notes: '',
    artifactPublicKeyPem: 'PUBLIC KEY',
    artifactKeyId: 'sha256:test',
    artifacts: [
      artifact,
      {
        ...artifact,
        name: 'lumen_amd64.deb',
        kind: 'deb',
        url: 'https://github.com/Hocine123321/lumen-desktop/releases/download/v0.2.0/lumen_amd64.deb'
      }
    ],
    manifestSignature: {
      algorithm: 'ed25519',
      keyId: 'sha256:test',
      publicKeyPem: 'PUBLIC KEY',
      signature: 'manifest-sig'
    },
    ...overrides
  };
}

describe('update rollout and version logic', () => {
  it('compares semantic versions', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBe(1);
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('0.1.0', '1.0.0')).toBe(-1);
    expect(compareVersions('v1.2.3-beta.1', '1.2.3')).toBe(0);
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
  });

  it('only treats newer versions (or rollback manifests) as candidates', () => {
    const manifest = makeManifest();
    expect(isManifestUpdateCandidate('0.1.0', manifest)).toBe(true);
    expect(isManifestUpdateCandidate('0.2.0', manifest)).toBe(false);
    expect(isManifestUpdateCandidate('0.3.0', manifest)).toBe(false);
    const rollback = makeManifest({ version: '0.1.0', rollback: true, rolloutPercent: 0 });
    expect(isManifestUpdateCandidate('0.2.0', rollback)).toBe(true);
  });

  it('buckets installs deterministically for staged rollout', () => {
    const bucket = rolloutBucket('install-abc', 'stable', '0.2.0');
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(100);
    expect(rolloutBucket('install-abc', 'stable', '0.2.0')).toBe(bucket);
    expect(rolloutBucket('install-abc', 'beta', '0.2.0')).not.toBe(bucket);
    expect(isRolloutEligible('install-abc', makeManifest({ rolloutPercent: 0 }))).toBe(false);
    expect(isRolloutEligible('install-abc', makeManifest({ rolloutPercent: 100 }))).toBe(true);
    const manifest = makeManifest({ rolloutPercent: 50 });
    const expected = bucket < 50;
    expect(isRolloutEligible('install-abc', manifest)).toBe(expected);
    expect(
      isRolloutEligible('install-abc', makeManifest({ rolloutPercent: 0, rollback: true }))
    ).toBe(true);
  });

  it('selects the artifact by kind and normalized arch', () => {
    const manifest = makeManifest();
    expect(selectUpdateArtifact(manifest, 'appimage', 'x64')?.name).toBe('Lumen-x86_64.AppImage');
    expect(selectUpdateArtifact(manifest, 'appimage', 'amd64')?.name).toBe('Lumen-x86_64.AppImage');
    expect(selectUpdateArtifact(manifest, 'deb', 'x64')?.name).toBe('lumen_amd64.deb');
    expect(selectUpdateArtifact(manifest, 'appimage', 'arm64')).toBeNull();
    expect(normalizeArch('amd64')).toBe('x64');
    expect(normalizeArch('arm64')).toBe('arm64');
  });

  it('builds a stable manifest signing payload', () => {
    const manifest = makeManifest();
    const payload = manifestSigningPayload(manifest);
    expect(payload).toContain('"rolloutPercent":100');
    expect(payload).not.toContain('manifestSignature');
    expect(manifestSigningPayload({ ...manifest, notes: 'changed' })).not.toBe(payload);
  });
});
