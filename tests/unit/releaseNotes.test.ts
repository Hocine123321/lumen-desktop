import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.resolve(process.cwd(), 'scripts/generate-release-notes.mjs');

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function initRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'lumen-notes-'));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test User']);
  return repo;
}

function commit(repo: string, message: string): string {
  git(repo, ['commit', '--allow-empty', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function runNotes(args: string[], cwd: string): string {
  return execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
}

describe('release notes generator', () => {
  it('summarizes commits since the previous tag and filters release-bot and merge commits', () => {
    const repo = initRepo();
    commit(repo, 'Initial release');
    git(repo, ['tag', 'v0.1.0']);
    const addHash = commit(repo, 'Add Updates center');
    const fixHash = commit(repo, 'Fix click targeting');
    commit(repo, 'Release v0.2.0 [skip release]');
    commit(repo, 'Publish stable channel 0.2.0');
    git(repo, ['checkout', '-b', 'feature']);
    const featureHash = commit(repo, 'Add signed release notes');
    git(repo, ['checkout', 'main']);
    git(repo, ['merge', '--no-ff', 'feature', '-m', 'Merge branch feature']);

    const output = runNotes(['--from', 'v0.1.0', '--to', 'HEAD'], repo);
    expect(output).toContain("## What's changed");
    expect(output).toContain(`- Add Updates center (${addHash.slice(0, 7)})`);
    expect(output).toContain(`- Fix click targeting (${fixHash.slice(0, 7)})`);
    expect(output).toContain(`- Add signed release notes (${featureHash.slice(0, 7)})`);
    expect(output).not.toContain('Initial release');
    expect(output).not.toContain('Release v0.2.0 [skip release]');
    expect(output).not.toContain('Publish stable channel');
    expect(output).not.toContain('Merge branch feature');
  });

  it('falls back to a maintenance note when no commits remain', () => {
    const repo = initRepo();
    const onlyHash = commit(repo, 'Only commit');
    const output = runNotes(['--from', onlyHash, '--to', onlyHash], repo);
    expect(output).toContain("## What's changed");
    expect(output).toContain('Maintenance release');
    expect(output).not.toContain('Only commit');
  });

  it('truncates notes to the requested limit and writes them to a file', () => {
    const repo = initRepo();
    for (let index = 0; index < 12; index += 1) {
      commit(repo, `Change number ${index} with a reasonably long description`);
    }
    const outPath = path.join(repo, 'release', 'RELEASE_NOTES.md');
    const output = runNotes(
      ['--to', 'HEAD', '--max-chars', '120', '--out', outPath],
      repo
    );
    const text = output.trim();
    expect(readFileSync(outPath, 'utf8').trim()).toBe(text);
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text).toContain("## What's changed");
    expect(text.endsWith('…')).toBe(true);
  });
});
