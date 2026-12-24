import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DiagnosticLog,
  formatDiagnosticLine,
  redactSecrets
} from '../../src/main/diagnostics';

const tempDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lumen-diag-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('diagnostic log redaction', () => {
  it('redacts configured secrets and common token patterns', () => {
    const text =
      'failed key AIza-secret-1234 and Bearer abcdef123456 plus ?key=mykey123&x=1 x-goog-api-key: headerSecret';
    const redacted = redactSecrets(text, ['AIza-secret-1234']);
    expect(redacted).not.toContain('AIza-secret-1234');
    expect(redacted).not.toContain('abcdef123456');
    expect(redacted).not.toContain('mykey123');
    expect(redacted).not.toContain('headerSecret');
    expect(redacted).toContain('[redacted]');
    expect(redacted).toContain('&x=1');
  });

  it('ignores very short secrets that would over-redact text', () => {
    expect(redactSecrets('abc abc', ['abc'])).toBe('abc abc');
  });
});

describe('DiagnosticLog', () => {
  it('keeps a newest-first ring and streams entries to listeners', async () => {
    const dir = await makeDir();
    const log = new DiagnosticLog({ directory: dir, maxEntries: 3 });
    const seen: string[] = [];
    const unsubscribe = log.subscribe((entry) => seen.push(entry.message));
    for (let i = 1; i <= 5; i += 1) log.log('info', 'test', `message ${i}`);
    expect(log.list().map((entry) => entry.message)).toEqual([
      'message 5',
      'message 4',
      'message 3'
    ]);
    expect(seen).toEqual(['message 1', 'message 2', 'message 3', 'message 4', 'message 5']);
    expect(log.info().entryCount).toBe(3);
    unsubscribe();
    log.log('warn', 'test', 'after unsubscribe');
    expect(seen).not.toContain('after unsubscribe');
    await log.flush();
    const file = await readFile(log.info().file, 'utf8');
    expect(file).toContain('after unsubscribe');
  });

  it('writes redacted lines to the log file', async () => {
    const dir = await makeDir();
    const log = new DiagnosticLog({ directory: dir });
    log.setSecrets(['gemini-secret-value', 'header-secret-value']);
    log.log(
      'error',
      'planner',
      'Request failed with gemini-secret-value',
      'Authorization: Bearer abcdef123456 header-secret-value'
    );
    await log.flush();
    const raw = await readFile(log.info().file, 'utf8');
    expect(raw).toContain('[planner]');
    expect(raw).toContain('[redacted]');
    expect(raw).not.toContain('gemini-secret-value');
    expect(raw).not.toContain('header-secret-value');
    expect(raw).not.toContain('abcdef123456');
    const exported = await log.exportText();
    expect(exported).toBe(raw);
  });

  it('clears entries and truncates the file', async () => {
    const dir = await makeDir();
    const log = new DiagnosticLog({ directory: dir });
    log.log('info', 'test', 'before clear');
    await log.flush();
    await log.clear();
    expect(log.list()).toEqual([]);
    expect(await log.exportText()).toBe('');
    log.log('info', 'test', 'after clear');
    await log.flush();
    expect(await log.exportText()).toContain('after clear');
  });

  it('rotates the file when it grows past the limit', async () => {
    const dir = await makeDir();
    const log = new DiagnosticLog({ directory: dir, maxFileBytes: 4096 });
    for (let i = 0; i < 120; i += 1) {
      log.log('info', 'rotation', `entry ${i} ${'x'.repeat(80)}`);
    }
    await log.flush();
    const current = await stat(log.info().file);
    const rotated = await stat(`${log.info().file}.1`);
    expect(current.size).toBeLessThanOrEqual(4096);
    expect(rotated.size).toBeGreaterThan(0);
  });

  it('formats single-line entries with data', () => {
    const line = formatDiagnosticLine({
      id: '1',
      timestamp: '2026-01-01T00:00:00.000Z',
      level: 'warn',
      category: 'observe',
      message: 'line one\nline two',
      data: 'detail'
    });
    expect(line).toBe('[2026-01-01T00:00:00.000Z] WARN  [observe] line one line two | detail');
  });

  it('recovers from a corrupt existing log path', async () => {
    const dir = await makeDir();
    const file = path.join(dir, 'lumen.log');
    await writeFile(file, '', 'utf8');
    const log = new DiagnosticLog({ directory: dir });
    log.log('info', 'test', 'works');
    await log.flush();
    expect(await readFile(file, 'utf8')).toContain('works');
  });
});
