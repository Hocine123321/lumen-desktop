import type { UpdateArtifact, UpdateChannel, UpdateManifest, UpdatePhase } from './types';

export const UPDATE_CHANNELS: UpdateChannel[] = ['stable', 'beta'];
export const DEFAULT_UPDATE_FEED_BASE =
  'https://raw.githubusercontent.com/Hocine123321/lumen-desktop/main/updates';
export const MAX_HEALTH_ATTEMPTS = 2;

export function updateChannelLabel(channel: UpdateChannel): string {
  return channel === 'beta' ? 'Beta' : 'Stable';
}

export function phaseLabel(phase: UpdatePhase): string {
  switch (phase) {
    case 'idle':
      return 'Idle';
    case 'checking':
      return 'Checking';
    case 'up-to-date':
      return 'Up to date';
    case 'available':
      return 'Update available';
    case 'downloading':
      return 'Downloading';
    case 'verifying':
      return 'Verifying';
    case 'blocked':
      return 'Paused during session';
    case 'downloaded':
      return 'Update downloaded';
    case 'restart-required':
      return 'Restart required';
    case 'restarting':
      return 'Restarting';
    case 'health-check':
      return 'Health check';
    case 'healthy':
      return 'Healthy';
    case 'rolled-back':
      return 'Rolled back';
    case 'error':
      return 'Update error';
    default:
      return 'Idle';
  }
}

export function parseVersion(version: string): number[] {
  const core = version.trim().replace(/^v/i, '').split('-')[0].split('+')[0];
  const parts = core.split('.').map((part) => Number.parseInt(part, 10));
  const normalized = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  return normalized.map((part) => (Number.isFinite(part) && part >= 0 ? part : 0));
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] > right[index]) return 1;
    if (left[index] < right[index]) return -1;
  }
  return 0;
}

export function isManifestUpdateCandidate(currentVersion: string, manifest: UpdateManifest): boolean {
  if (manifest.version === currentVersion) return false;
  if (manifest.rollback) return true;
  return compareVersions(manifest.version, currentVersion) > 0;
}

/** FNV-1a bucket in [0, 99], stable across runs for an install/channel/version tuple. */
export function rolloutBucket(installId: string, channel: UpdateChannel, version: string): number {
  const input = `${installId}:${channel}:${version}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function isRolloutEligible(installId: string, manifest: UpdateManifest): boolean {
  if (manifest.rollback) return true;
  const percent = Math.max(0, Math.min(100, Math.floor(manifest.rolloutPercent)));
  if (percent >= 100) return true;
  if (percent <= 0) return false;
  return rolloutBucket(installId, manifest.channel, manifest.version) < percent;
}

export function normalizeArch(arch: string): string {
  if (arch === 'x64' || arch === 'amd64') return 'x64';
  if (arch === 'arm64') return 'arm64';
  return arch;
}

export function selectUpdateArtifact(
  manifest: UpdateManifest,
  kind: 'appimage' | 'deb',
  arch: string
): UpdateArtifact | null {
  const wantedArch = normalizeArch(arch);
  return (
    manifest.artifacts.find(
      (artifact) => artifact.kind === kind && normalizeArch(artifact.arch) === wantedArch
    ) ?? null
  );
}

export type ManifestSigningInput = Omit<UpdateManifest, 'manifestSignature'>;

/**
 * Canonical bytes signed by the release script (Ed25519) for a channel manifest.
 * The same property order and normalization must be used by the signing script
 * and the update verifier.
 */
export function manifestSigningPayload(manifest: ManifestSigningInput): string {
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
