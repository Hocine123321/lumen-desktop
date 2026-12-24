#!/usr/bin/env node
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify
} from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function fail(message) {
  console.error(`sign-release: ${message}`);
  process.exit(1);
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function sha512Hex(data) {
  return createHash('sha512').update(data).digest('hex');
}

function inferKind(name) {
  if (name.endsWith('.AppImage')) return 'appimage';
  if (name.endsWith('.deb')) return 'deb';
  return null;
}

function inferArch(name) {
  if (/(arm64|aarch64)/i.test(name)) return 'arm64';
  if (/(x64|amd64|x86_64)/i.test(name)) return 'x64';
  return 'x64';
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

const MAX_NOTES_CHARS = 4000;

async function resolveNotes(args, fallback) {
  let raw = fallback;
  if (typeof args.notes === 'string') raw = args.notes;
  if (args['notes-file'] !== undefined) {
    if (typeof args['notes-file'] !== 'string' || !args['notes-file'].trim()) {
      fail('--notes-file requires a path.');
    }
    try {
      raw = await readFile(path.resolve(args['notes-file']), 'utf8');
    } catch (error) {
      fail(
        `could not read --notes-file: ${error instanceof Error ? error.message : error}`
      );
    }
  }
  return String(raw ?? '').trim().slice(0, MAX_NOTES_CHARS);
}

function manifestSigningPayload(manifest) {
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

function loadSigningKey() {
  const raw = (process.env.LUMEN_SIGNING_PRIVATE_KEY || '').trim();
  let privateKey;
  let source;
  if (raw) {
    const pem = raw.includes('BEGIN')
      ? raw.replace(/\\n/g, '\n')
      : Buffer.from(raw, 'base64').toString('utf8');
    try {
      privateKey = createPrivateKey(pem);
    } catch (error) {
      fail(`could not parse LUMEN_SIGNING_PRIVATE_KEY: ${error instanceof Error ? error.message : error}`);
    }
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      fail(`LUMEN_SIGNING_PRIVATE_KEY must be an Ed25519 key (found ${privateKey.asymmetricKeyType})`);
    }
    source = 'secret';
  } else {
    privateKey = generateKeyPairSync('ed25519').privateKey;
    source = 'ephemeral';
    console.warn('sign-release: LUMEN_SIGNING_PRIVATE_KEY is not set; using an ephemeral Ed25519 key for this run.');
  }
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyPem = String(publicKey.export({ type: 'spki', format: 'pem' }));
  const keyId = `sha256:${sha256Hex(spki).slice(0, 16)}`;
  return { privateKey, publicKey, publicKeyPem, keyId, source };
}

function parseRollout(value) {
  const percent = Number.parseInt(String(value ?? '100'), 10);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    fail(`rollout percent must be an integer from 0 to 100 (got "${value}")`);
  }
  return percent;
}

function resolveChannel(args, tag, version) {
  const channel = args.channel || (tag.includes('-') || version.includes('-') ? 'beta' : 'stable');
  if (channel !== 'stable' && channel !== 'beta') {
    fail(`channel must be "stable" or "beta" (got "${channel}")`);
  }
  return channel;
}

function releaseUrl(serverUrl, repo, tag, name) {
  return `${serverUrl}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

function signedManifest(base, privateKey, manifestKey) {
  const payload = Buffer.from(manifestSigningPayload(base), 'utf8');
  const signature = sign(null, payload, privateKey).toString('base64');
  return {
    ...base,
    manifestSignature: {
      algorithm: 'ed25519',
      keyId: manifestKey.keyId,
      publicKeyPem: manifestKey.publicKeyPem,
      signature
    }
  };
}

async function buildFromDirectory(args, key) {
  const fromDir = path.resolve(args['from-dir']);
  const outDir = path.resolve(args.out || '.');
  const serverUrl = (args['server-url'] || process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const repo = args.repo || process.env.GITHUB_REPOSITORY;
  if (!repo) fail('--repo or GITHUB_REPOSITORY is required.');
  const provenance = JSON.parse(await readFile(path.join(fromDir, 'provenance.json'), 'utf8'));
  if (!provenance || !provenance.signer || !Array.isArray(provenance.artifacts)) {
    fail('provenance.json is missing signer or artifacts.');
  }
  const tag = args.tag || provenance.tag;
  const version = args.version || provenance.version || tag.replace(/^v/i, '');
  const channel = resolveChannel(args, tag, version);
  const rolloutPercent = parseRollout(args.rollout ?? provenance.rolloutPercent ?? 100);
  const rollback = args.rollback === true || args.rollback === 'true';
  const notes = await resolveNotes(args, provenance.notes || '');
  const artifactKey = {
    algorithm: 'ed25519',
    keyId: provenance.signer.keyId,
    publicKeyPem: provenance.signer.publicKeyPem
  };
  const artifacts = [];
  for (const record of provenance.artifacts) {
    const name = record.name;
    const kind = record.kind || inferKind(name);
    if (!kind) fail(`cannot infer artifact kind for ${name}`);
    const arch = record.arch || inferArch(name);
    const bytes = await readFile(path.join(fromDir, name));
    if (bytes.length !== record.size) fail(`size mismatch for ${name}`);
    if (sha256Hex(bytes) !== record.sha256) fail(`SHA-256 mismatch for ${name}`);
    if (sha512Hex(bytes) !== record.sha512) fail(`SHA-512 mismatch for ${name}`);
    let verified = false;
    try {
      verified = verify(
        null,
        bytes,
        artifactKey.publicKeyPem,
        Buffer.from(record.signature, 'base64')
      );
    } catch {
      verified = false;
    }
    if (!verified) fail(`artifact signature verification failed for ${name}`);
    artifacts.push({
      name,
      kind,
      arch,
      url: releaseUrl(serverUrl, repo, tag, name),
      size: record.size,
      sha256: record.sha256,
      sha512: record.sha512,
      signature: record.signature
    });
  }
  artifacts.sort((left, right) => compareText(left.name, right.name));
  const base = {
    schemaVersion: 1,
    channel,
    version,
    tag,
    publishedAt: new Date().toISOString(),
    rolloutPercent,
    rollback,
    notes,
    artifactPublicKeyPem: artifactKey.publicKeyPem,
    artifactKeyId: artifactKey.keyId,
    artifacts
  };
  const manifest = signedManifest(base, key.privateKey, key);
  await mkdir(outDir, { recursive: true });
  const manifestPath = path.join(outDir, `${channel}.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`sign-release: wrote ${manifestPath} (artifact key ${artifactKey.keyId}, manifest key ${key.keyId})`);
}

async function signReleaseDirectory(args, key) {
  const dir = path.resolve(args.dir || 'release');
  const outDir = path.resolve(args.out || dir);
  const serverUrl = (args['server-url'] || process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const repo = args.repo || process.env.GITHUB_REPOSITORY;
  if (!repo) fail('--repo or GITHUB_REPOSITORY is required.');
  const tag = args.tag || process.env.GITHUB_REF_NAME;
  if (!tag) fail('--tag or GITHUB_REF_NAME is required.');
  const version = args.version || tag.replace(/^v/i, '');
  const channel = resolveChannel(args, tag, version);
  const rolloutPercent = parseRollout(args.rollout ?? 100);
  const rollback = args.rollback === true || args.rollback === 'true';
  const notes = await resolveNotes(args, '');
  const commit = args.commit || process.env.GITHUB_SHA || '';
  const workflow = args.workflow || process.env.GITHUB_WORKFLOW_REF || process.env.GITHUB_WORKFLOW || '';
  const runId = args['run-id'] || process.env.GITHUB_RUN_ID || '';
  const runAttempt = args['run-attempt'] || process.env.GITHUB_RUN_ATTEMPT || '';

  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /^Lumen-.*\.AppImage$/.test(name) || /^lumen_.*\.deb$/.test(name))
    .sort(compareText);
  if (names.length === 0) fail(`no Lumen AppImage or deb artifacts found in ${dir}`);

  await mkdir(outDir, { recursive: true });
  const artifacts = [];
  const provenanceArtifacts = [];
  for (const name of names) {
    const filePath = path.join(dir, name);
    const bytes = await readFile(filePath);
    const info = await stat(filePath);
    const kind = inferKind(name);
    if (!kind) fail(`cannot infer artifact kind for ${name}`);
    const arch = inferArch(name);
    const sha256 = sha256Hex(bytes);
    const sha512 = sha512Hex(bytes);
    const signature = sign(null, bytes, key.privateKey).toString('base64');
    await writeFile(path.join(outDir, `${name}.sig`), `${signature}\n`, 'utf8');
    const artifact = {
      name,
      kind,
      arch,
      url: releaseUrl(serverUrl, repo, tag, name),
      size: info.size,
      sha256,
      sha512,
      signature
    };
    artifacts.push(artifact);
    provenanceArtifacts.push({
      ...artifact,
      signatureFile: `${name}.sig`
    });
  }
  artifacts.sort((left, right) => compareText(left.name, right.name));

  const checksumLines = provenanceArtifacts
    .slice()
    .sort((left, right) => compareText(left.name, right.name))
    .map((artifact) => `${artifact.sha256}  ${artifact.name}`);
  const checksumBytes = Buffer.from(`${checksumLines.join('\n')}\n`, 'utf8');
  await writeFile(path.join(outDir, 'SHA256SUMS.txt'), checksumBytes);
  const checksumSignature = sign(null, checksumBytes, key.privateKey).toString('base64');
  await writeFile(path.join(outDir, 'SHA256SUMS.txt.sig'), `${checksumSignature}\n`, 'utf8');
  await writeFile(path.join(outDir, 'lumen-release-public.pem'), key.publicKeyPem, 'utf8');

  const provenance = {
    schemaVersion: 'lumen-release-provenance/v1',
    generatedAt: new Date().toISOString(),
    repository: repo,
    serverUrl,
    workflow,
    runId,
    runAttempt,
    commit,
    tag,
    version,
    channel,
    rolloutPercent,
    rollback,
    notes,
    signer: {
      algorithm: 'ed25519',
      keyId: key.keyId,
      publicKeyPem: key.publicKeyPem,
      source: key.source
    },
    artifacts: provenanceArtifacts,
    checksums: {
      sha256File: 'SHA256SUMS.txt',
      signatureFile: 'SHA256SUMS.txt.sig',
      signature: checksumSignature
    }
  };
  const provenanceBytes = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  await writeFile(path.join(outDir, 'provenance.json'), provenanceBytes);
  await writeFile(
    path.join(outDir, 'provenance.json.sig'),
    `${sign(null, provenanceBytes, key.privateKey).toString('base64')}\n`,
    'utf8'
  );

  const base = {
    schemaVersion: 1,
    channel,
    version,
    tag,
    publishedAt: new Date().toISOString(),
    rolloutPercent,
    rollback,
    notes,
    artifactPublicKeyPem: key.publicKeyPem,
    artifactKeyId: key.keyId,
    artifacts
  };
  const manifest = signedManifest(base, key.privateKey, key);
  const manifestPath = path.join(outDir, `${channel}.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(
    `sign-release: signed ${artifacts.length} artifact(s) for ${channel} ${version} (${tag}); ` +
      `rollout ${rolloutPercent}%; signer ${key.keyId} (${key.source})`
  );
  console.log(`sign-release: wrote ${path.join(outDir, 'SHA256SUMS.txt')}, provenance.json, ${path.basename(manifestPath)}`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    'Usage: node scripts/sign-release.mjs --dir release --repo owner/name --tag v0.1.0 --version 0.1.0 ' +
      '[--channel stable|beta] [--rollout 100] [--rollback] [--notes <text>] [--notes-file <path>] [--out release]\n' +
      '       node scripts/sign-release.mjs --from-dir <assets-dir> --repo owner/name --tag v0.1.0 ' +
      '[--channel stable|beta] [--rollout 100] [--rollback] [--notes <text>] [--notes-file <path>] --out updates'
  );
  process.exit(0);
}
const key = loadSigningKey();
if (args['from-dir']) {
  await buildFromDirectory(args, key);
} else if (args['manifest-only']) {
  fail('--manifest-only requires --from-dir');
} else {
  await signReleaseDirectory(args, key);
}
