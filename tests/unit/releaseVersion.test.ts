import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.resolve(process.cwd(), 'scripts/next-release-version.mjs');

function run(args: string[]): string {
  return execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }).trim();
}

describe('next release version script', () => {
  it('bumps the minor version when the current version is already tagged', () => {
    expect(run(['--current-version', '0.1.0', '--tags', 'v0.1.0'])).toBe('0.2.0');
    expect(run(['--current-version', '0.2.0', '--tags', 'v0.1.0 v0.2.0'])).toBe('0.3.0');
    expect(run(['--current-version', '0.2.0', '--tags', 'v0.2.0 v0.4.0'])).toBe('0.5.0');
  });

  it('uses a manually bumped package version when it is ahead of every tag', () => {
    expect(run(['--current-version', '0.5.0', '--tags', 'v0.3.0'])).toBe('0.5.0');
    expect(run(['--current-version', '1.2.0', '--tags', 'v1.1.0'])).toBe('1.2.0');
    expect(run(['--current-version', '0.1.0', '--tags', ' '])).toBe('0.1.0');
  });

  it('writes the next version without changing other package fields', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lumen-version-'));
    const packagePath = path.join(dir, 'package.json');
    writeFileSync(
      packagePath,
      `${JSON.stringify({ name: 'lumen-desktop', version: '0.1.0', private: true }, null, 2)}\n`,
      'utf8'
    );

    expect(run(['--package', packagePath, '--tags', 'v0.1.0', '--write'])).toBe('0.2.0');
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      name: string;
      version: string;
      private: boolean;
    };
    expect(pkg).toEqual({ name: 'lumen-desktop', version: '0.2.0', private: true });
  });

  it('fails clearly on an invalid package version', () => {
    expect(() => run(['--current-version', 'not-a-version', '--tags', ''])).toThrow();
  });
});
