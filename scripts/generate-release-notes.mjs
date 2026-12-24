#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_MAX_CHARS = 4000;
const FALLBACK_NOTE = '- Maintenance release with internal improvements.';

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
  console.error(`generate-release-notes: ${message}`);
  process.exit(1);
}

function stringArg(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    fail(`--${key} requires a value.`);
  }
  return value.trim();
}

function truncate(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function isIgnoredSubject(subject) {
  if (/^Release v\S+ \[skip release\]$/.test(subject)) return true;
  if (/^Publish (stable|beta) channel /.test(subject)) return true;
  return false;
}

function readCommits(fromRef, toRef) {
  const gitArgs = ['log', '--no-merges', '--format=%H%x09%s'];
  if (fromRef) gitArgs.push(`${fromRef}..${toRef}`);
  else gitArgs.push(toRef);
  let output;
  try {
    output = execFileSync('git', gitArgs, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024
    });
  } catch (error) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.trim().split('\n').slice(-1)[0]
        : error instanceof Error
          ? error.message
          : String(error);
    fail(`git log failed: ${detail}`);
  }
  return String(output)
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const tab = line.indexOf('\t');
      const hash = tab >= 0 ? line.slice(0, tab).trim() : line.trim();
      const subject = tab >= 0 ? line.slice(tab + 1) : '';
      return { hash, subject: subject.replace(/\s+/g, ' ').trim() };
    })
    .filter((commit) => commit.hash && commit.subject);
}

function formatNotes(commits, maxChars) {
  const bullets = commits
    .filter((commit) => !isIgnoredSubject(commit.subject))
    .map((commit) => `- ${commit.subject} (${commit.hash.slice(0, 7)})`);
  const body = bullets.length > 0 ? bullets : [FALLBACK_NOTE];
  return truncate(["## What's changed", '', ...body].join('\n'), maxChars);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(
    'Usage: node scripts/generate-release-notes.mjs [--from <previous-tag>] [--to <rev>] ' +
      '[--out <path>] [--max-chars 4000]\n' +
      'Reads commits from git and writes signed-ready release notes (defaults: --to HEAD, stdout, 4000 chars).'
  );
  process.exit(0);
}

const fromRef = stringArg(args, 'from');
const toRef = stringArg(args, 'to') ?? 'HEAD';
let maxChars = DEFAULT_MAX_CHARS;
if (args['max-chars'] !== undefined) {
  const raw = stringArg(args, 'max-chars');
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== raw) {
    fail(`--max-chars must be a positive integer (got "${raw}")`);
  }
  maxChars = parsed;
}

const notes = formatNotes(readCommits(fromRef, toRef), maxChars);
const outPath = stringArg(args, 'out');
if (outPath) {
  const resolved = path.resolve(outPath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${notes}\n`, 'utf8');
  console.error(`generate-release-notes: wrote ${resolved} (${notes.length} chars)`);
} else {
  process.stdout.write(`${notes}\n`);
}
