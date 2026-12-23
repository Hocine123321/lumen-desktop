#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ''
  };
}

function compareBase(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function nextReleaseVersion(currentVersion, existingTags = []) {
  const current = parseVersion(currentVersion);
  if (!current) {
    throw new Error(`Invalid package.json version "${currentVersion}".`);
  }
  let maxBase = null;
  for (const tag of existingTags) {
    const parsed = parseVersion(tag);
    if (!parsed) continue;
    const base = { major: parsed.major, minor: parsed.minor, patch: parsed.patch };
    if (!maxBase || compareBase(base, maxBase) > 0) maxBase = base;
  }
  const currentBase = { major: current.major, minor: current.minor, patch: current.patch };
  if (!maxBase || compareBase(currentBase, maxBase) > 0) {
    return String(currentVersion).trim().replace(/^v/i, '');
  }
  return `${maxBase.major}.${maxBase.minor + 1}.0`;
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function readGitTags() {
  try {
    return execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/next-release-version.mjs [--package package.json] ' +
        '[--current-version 0.1.0] [--tags "v0.1.0 v0.2.0"] [--write]\n' +
        'Prints the next minor release version (for example 0.2.0) and optionally updates package.json.'
    );
    return;
  }

  const packagePath = typeof args.package === 'string' ? args.package : 'package.json';
  let pkg = null;
  let currentVersion = typeof args['current-version'] === 'string' ? args['current-version'] : '';
  if (!currentVersion) {
    pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
    currentVersion = pkg.version;
  }
  const tags =
    typeof args.tags === 'string'
      ? args.tags.split(/[\s,]+/).filter(Boolean)
      : readGitTags();

  let next;
  try {
    next = nextReleaseVersion(currentVersion, tags);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  if (args.write) {
    if (!pkg) pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
    pkg.version = next;
    writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  console.log(next);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
