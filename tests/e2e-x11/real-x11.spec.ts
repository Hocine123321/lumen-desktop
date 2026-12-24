import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let app: ElectronApplication;
let page: Page;
let targetScript = '';
let atspiScript = '';
const children: ChildProcess[] = [];

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function xdotool(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('xdotool', args, { timeout: 6000 });
  return String(stdout);
}

async function findLumenWindow(): Promise<string> {
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    try {
      const out = await xdotool(['search', '--onlyvisible', '--name', 'Lumen']);
      const ids = out.trim().split(/\r?\n/).filter(Boolean);
      if (ids.length > 0) return ids[0];
    } catch {
      // The window is not mapped yet.
    }
    await wait(200);
  }
  throw new Error('Lumen window was not found with xdotool.');
}

function childExit(child: ChildProcess): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once('exit', (code) => finish(code));
    child.once('error', () => finish(null));
  });
}

function spawnTarget(): { child: ChildProcess; exit: Promise<number | null> } {
  const child = spawn('python3', [targetScript], {
    stdio: 'ignore',
    env: { ...process.env, NO_AT_BRIDGE: '1' }
  });
  children.push(child);
  return { child, exit: childExit(child) };
}

function spawnAtspiTarget(): { child: ChildProcess; exit: Promise<number | null> } {
  const env = { ...process.env };
  delete env.NO_AT_BRIDGE;
  env.GTK_MODULES = env.GTK_MODULES ? `${env.GTK_MODULES}:atk-bridge` : 'atk-bridge';
  const child = spawn('python3', [atspiScript], { stdio: 'ignore', env });
  children.push(child);
  return { child, exit: childExit(child) };
}

async function findWindowByTitle(title: string): Promise<string> {
  const end = Date.now() + 9000;
  while (Date.now() < end) {
    for (const args of [
      ['search', '--onlyvisible', '--name', `^${title}$`],
      ['search', '--onlyvisible', '--name', title]
    ]) {
      try {
        const out = await xdotool(args);
        const ids = out.trim().split(/\r?\n/).filter(Boolean);
        if (ids.length > 0) return ids[ids.length - 1];
      } catch {
        // Try the other title search below.
      }
    }
    await wait(200);
  }
  throw new Error(`The ${title} window was not found with xdotool.`);
}

async function findTargetWindow(): Promise<string> {
  return findWindowByTitle('Lumen X11 target');
}

async function openTargetWindow(): Promise<{
  child: ChildProcess;
  exit: Promise<number | null>;
}> {
  const { child, exit } = spawnTarget();
  const id = await findTargetWindow();
  await xdotool(['windowmove', id, '20', '20']);
  await xdotool(['windowraise', id]).catch(() => undefined);
  await xdotool(['windowactivate', id]).catch(() => undefined);
  await wait(500);
  return { child, exit };
}

async function openAtspiTarget(): Promise<{
  child: ChildProcess;
  exit: Promise<number | null>;
}> {
  const { child, exit } = spawnAtspiTarget();
  const id = await findWindowByTitle('Lumen AT-SPI target');
  await xdotool(['windowmove', id, '20', '20']);
  await xdotool(['windowraise', id]).catch(() => undefined);
  await xdotool(['windowactivate', id]).catch(() => undefined);
  await wait(2000);
  return { child, exit };
}

async function stopTarget(child: ChildProcess, exit: Promise<number | null>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([exit, wait(3000)]);
}

async function expectExit(
  exitPromise: Promise<number | null>,
  expectedCode: number,
  timeoutMs = 5000
): Promise<void> {
  const result = await Promise.race([
    exitPromise,
    wait(timeoutMs).then(() => 'timeout' as const)
  ]);
  expect(result).toBe(expectedCode);
}

async function startReplanProvider(): Promise<{
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: Buffer | string) => {
      raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    request.on('end', () => {
      requests.push(raw);
      const replan = raw.includes('You are replanning the remaining steps');
      const plan = replan
        ? {
            title: 'Retry OK',
            summary: 'Focus the target window and click OK after replanning.',
            warnings: [],
            steps: [
              {
                kind: 'focus',
                label: 'Focus the target window',
                target: { role: 'window', label: 'Lumen X11 target' },
                requiresApproval: false,
                risk: 'low'
              },
              {
                kind: 'click',
                label: 'Click the OK button',
                target: { role: 'button', label: 'OK' },
                requiresApproval: false,
                risk: 'low',
                verification: { kind: 'changed', timeoutMs: 1800 }
              }
            ]
          }
        : {
            title: 'Missing first',
            summary: 'Try a missing target first.',
            warnings: [],
            steps: [
              {
                kind: 'click',
                label: 'Click the missing target',
                target: { role: 'button', label: 'Missing target', exact: true },
                requiresApproval: false,
                risk: 'low',
                verification: { kind: 'changed', timeoutMs: 800 }
              }
            ]
          };
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      })
  };
}

async function expectApprovalResolved(): Promise<void> {
  await expect(page.getByTestId('approval-modal')).toBeVisible({ timeout: 35_000 });
  try {
    await expect(page.getByTestId('approval-target')).not.toContainText('not resolved yet', {
      timeout: 15_000
    });
    await expect(page.getByTestId('approval-target')).toContainText('Resolved target:', {
      timeout: 1500
    });
    await expect(page.getByTestId('approval-target')).toContainText('OCR', { timeout: 1500 });
  } catch (error) {
    const approval =
      (await page.getByTestId('approval-target').textContent().catch(() => '')) ?? '';
    const observation =
      (await page.getByTestId('observation').textContent().catch(() => '')) ?? '';
    const log = (await page.getByTestId('action-log').textContent().catch(() => '')) ?? '';
    throw new Error(
      `Approval target did not resolve via OCR: ${
        error instanceof Error ? error.message : String(error)
      }\nApproval: ${approval}\nObservation: ${observation}\nLog: ${log}`
    );
  }
}

async function waitForSessionEnd(): Promise<void> {
  await expect(page.getByTestId('status')).toHaveText(/done|error/, { timeout: 35_000 });
  const status = (await page.getByTestId('status').textContent())?.trim();
  if (status === 'done') return;
  const error = (await page.getByTestId('error').textContent().catch(() => '')) ?? '';
  const observation = (await page.getByTestId('observation').textContent().catch(() => '')) ?? '';
  const log = (await page.getByTestId('action-log').textContent().catch(() => '')) ?? '';
  throw new Error(
    `Session ended with "${status ?? 'unknown'}": ${error}\nObservation: ${observation}\nLog: ${log}`
  );
}

test.describe.serial('Lumen real X11 session', () => {
  test.beforeAll(async () => {
    targetScript = path.join(tmpdir(), `lumen-x11-target-${process.pid}.py`);
    writeFileSync(
      targetScript,
      [
        'import sys',
        'import tkinter as tk',
        '',
        'result = [0]',
        'root = tk.Tk()',
        'root.title("Lumen X11 target")',
        'root.geometry("+20+20")',
        '',
        'def choose(code):',
        '    result[0] = code',
        '    root.quit()',
        '',
        'tk.Label(root, text="Lumen X11 target window", font=("DejaVu Sans", 16)).pack(padx=24, pady=10)',
        'row = tk.Frame(root)',
        'row.pack(padx=18, pady=10)',
        'for text, code in (("Send", 101), ("Delete", 102), ("OK", 103)):',
        '    tk.Button(row, text=text, font=("DejaVu Sans", 16, "bold"), width=7, command=lambda c=code: choose(c)).pack(side="left", padx=6)',
        'root.mainloop()',
        'sys.exit(result[0])',
        ''
      ].join('\n')
    );

    atspiScript = path.join(tmpdir(), `lumen-atspi-target-${process.pid}.py`);
    writeFileSync(
      atspiScript,
      [
        'import gi',
        'gi.require_version("Gtk", "3.0")',
        'from gi.repository import Gtk',
        '',
        'class AtspiTarget(Gtk.Window):',
        '    def __init__(self):',
        '        super().__init__(title="Lumen AT-SPI target")',
        '        self.set_default_size(360, 160)',
        '        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)',
        '        box.set_border_width(24)',
        '        self.add(box)',
        '        label = Gtk.Label(label="Lumen AT-SPI target")',
        '        box.pack_start(label, False, False, 0)',
        '        button = Gtk.Button(label="OK")',
        '        button.connect("clicked", self.on_ok)',
        '        box.pack_start(button, False, False, 0)',
        '        self.connect("destroy", Gtk.main_quit)',
        '        self.show_all()',
        '    def on_ok(self, _button):',
        '        Gtk.main_quit()',
        '',
        'window = AtspiTarget()',
        'Gtk.main()',
        ''
      ].join('\n')
    );

    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'screen',
        LUMEN_DRIVER: 'xdotool',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        LUMEN_UPDATE_DISABLED: '1',
        LUMEN_USER_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'lumen-x11-e2e-')),
        GEMINI_API_KEY: ''
      }
    });
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
    await page.getByTestId('app-mode-lab').click();
    await expect(page.getByTestId('show-me')).toBeVisible({ timeout: 15_000 });

    const lumenId = await findLumenWindow();
    await xdotool(['windowmove', lumenId, '690', '280']);
    await xdotool(['windowraise', lumenId]).catch(() => undefined);
    await wait(300);
    await page.getByTestId('mode-select').selectOption('drive');
  });

  test.afterAll(async () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    }
    await app?.close();
  });

  test('captures the real X11 screen continuously', async () => {
    await page.getByTestId('start-capture').click();
    await expect(page.getByTestId('capture-mode')).toHaveText('screen', { timeout: 15_000 });
    await expect(page.getByTestId('capture-preview')).toBeVisible();
    await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');
    await expect(page.getByTestId('perception-status')).toContainText('x11');
    await expect(page.getByTestId('perception-status')).toContainText('FPS');
    await wait(1300);
    await expect(page.getByTestId('capture-mode')).toHaveText('screen');
    await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');
  });

  test('read-only and dry-run leave the real target untouched, then Drive clicks OK', async () => {
    test.setTimeout(90_000);
    const { child, exit } = await openTargetWindow();
    const log = page.getByTestId('action-log');

    await page.getByTestId('mode-select').selectOption('read-only');
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(log).toContainText('Read-only: skipped click step "Click the OK button"', {
      timeout: 35_000
    });
    await expect(log).toContainText('Read-only session complete — no actions were executed.', {
      timeout: 35_000
    });
    await expect(page.getByTestId('status')).toHaveText('done', { timeout: 10_000 });
    expect(child.exitCode).toBeNull();

    await page.getByTestId('mode-select').selectOption('dry-run');
    await page.getByTestId('plan-run').click();
    await expect(log).toContainText(
      'Dry run: would click button "OK" — resolves to "OK" (text, OCR',
      { timeout: 35_000 }
    );
    await expect(log).toContainText('Dry run complete — no actions were executed.', {
      timeout: 35_000
    });
    await expect(page.getByTestId('status')).toHaveText('done', { timeout: 10_000 });
    expect(child.exitCode).toBeNull();

    await page.getByTestId('mode-select').selectOption('drive');
    await page.getByTestId('plan-run').click();
    await expectExit(exit, 103);
    await expect(page.getByTestId('status')).toHaveText('done', { timeout: 35_000 });
    await expect(log).toContainText('xdotool click on "OK"');
  });

  test('clicks the real OK button found through OCR and verifies the screen changed', async () => {
    test.setTimeout(90_000);
    const { exit } = await openTargetWindow();
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await waitForSessionEnd();
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('Plan: Click OK');
    await expect(log).toContainText('xdotool click on "OK"');
    await expect(log).toContainText('OCR');
    await expect(log).toContainText('Verified: screen changed');
    await expectExit(exit, 103);
  });

  test('pauses for approval on Send and clicks the real Send button', async () => {
    test.setTimeout(90_000);
    const { exit } = await openTargetWindow();
    await page.getByTestId('request-input').fill('Click Send');
    await page.getByTestId('plan-run').click();
    await expectApprovalResolved();
    await expect(page.getByTestId('status')).toHaveText('awaiting approval');
    await page.getByTestId('approve').click();
    await waitForSessionEnd();
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('Approved: Send the prepared message');
    await expect(log).toContainText('xdotool click on "Send"');
    await expect(log).toContainText('Verified: screen changed');
    await expectExit(exit, 101);
  });

  test('pauses for approval on Delete and clicks the real Delete button', async () => {
    test.setTimeout(90_000);
    const { exit } = await openTargetWindow();
    await page.getByTestId('request-input').fill('Click Delete');
    await page.getByTestId('plan-run').click();
    await expectApprovalResolved();
    await expect(page.getByTestId('status')).toHaveText('awaiting approval');
    await page.getByTestId('approve').click();
    await waitForSessionEnd();
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('Approved: Delete the selected item');
    await expect(log).toContainText('xdotool click on "Delete"');
    await expect(log).toContainText('Verified: screen changed');
    await expectExit(exit, 102);
  });

  test('denies the real Send approval without clicking the target', async () => {
    test.setTimeout(90_000);
    const { child, exit } = await openTargetWindow();
    await page.getByTestId('mode-select').selectOption('drive');
    await page.getByTestId('request-input').fill('Click Send');
    await page.getByTestId('plan-run').click();
    await expectApprovalResolved();
    await expect(page.getByTestId('status')).toHaveText('awaiting approval');
    await page.getByTestId('deny').click();
    await expect(page.getByTestId('status')).toHaveText('stopped');
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('Denied. No send or delete action ran.');
    await wait(500);
    expect(child.exitCode).toBeNull();
    await stopTarget(child, exit);
  });

  test('clicks a real GTK dialog on the X11 desktop', async () => {
    test.setTimeout(90_000);
    const { exit } = await openAtspiTarget();
    await page.getByTestId('mode-select').selectOption('drive');
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expectExit(exit, 0);
    await expect(page.getByTestId('status')).toHaveText('done', { timeout: 35_000 });
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('xdotool click on "OK" (button, accessibility');
    await expect(page.getByTestId('observation')).toContainText('Lumen AT-SPI target');
    await expect(page.getByTestId('observation')).toContainText('OCR: ready');
  });

  test('clicks an AT-SPI target window when Lumen overlaps it', async () => {
    test.setTimeout(90_000);
    const { child, exit } = await openAtspiTarget();
    try {
      const targetId = await findWindowByTitle('Lumen AT-SPI target');
      const lumenId = await findLumenWindow();
      // Place the target directly behind Lumen, then focus Lumen on top so the
      // observation and click must survive the overlap and bring the target forward.
      await xdotool(['windowmove', targetId, '760', '320']);
      await xdotool(['windowraise', lumenId]).catch(() => undefined);
      await xdotool(['windowactivate', lumenId]).catch(() => undefined);
      await wait(400);
      await page.getByTestId('mode-select').selectOption('drive');
      await page.getByTestId('request-input').fill('Click OK');
      await page.getByTestId('plan-run').click();
      await expectExit(exit, 0, 25_000);
      await expect(page.getByTestId('status')).toHaveText('done', { timeout: 45_000 });
      const log = page.getByTestId('action-log');
      await expect(log).toContainText('xdotool click on "OK" (button, accessibility');
    } finally {
      await stopTarget(child, exit);
    }
  });

  test('types into the Lumen scratch field with xdotool and verifies the DOM', async () => {
    test.setTimeout(90_000);
    await page.getByTestId('scratch').fill('');
    await page.getByTestId('request-input').fill('Type "Lumen X11 note"');
    await page.getByTestId('plan-run').click();
    await waitForSessionEnd();
    await expect(page.getByTestId('scratch')).toHaveValue('Lumen X11 note', { timeout: 10_000 });
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('xdotool type');
    await expect(log).toContainText('Verified: scratch field shows "Lumen X11 note"');
  });

  test('replans after a missing target and finishes the original request', async () => {
    test.setTimeout(120_000);
    const mock = await startReplanProvider();
    try {
      const { exit } = await openTargetWindow();
      await page.getByTestId('nav-settings').click();
      await page.getByTestId('custom-provider-add').click();
      await page.getByTestId('custom-provider-name').fill('Replan test planner');
      await page.getByTestId('custom-provider-base-url').fill(mock.baseUrl);
      await page.getByTestId('custom-provider-api-key').fill('replan-secret');
      await page.getByTestId('custom-provider-model').fill('replan-model');
      await page.getByTestId('custom-provider-format').selectOption('openai');
      await page.getByTestId('custom-provider-save').click();
      await page
        .getByTestId('custom-provider-row')
        .filter({ hasText: 'Replan test planner' })
        .getByTestId('custom-provider-use')
        .click();
      await page.getByTestId('save-settings').click();
      await expect(page.getByTestId('settings-save-status')).toContainText('Settings saved.');
      await page.getByTestId('nav-session').click();
      await page.getByTestId('mode-select').selectOption('drive');
      await page.getByTestId('provider-select').selectOption('custom');
      await page.getByTestId('request-input').fill('Click OK');
      await page.getByTestId('plan-run').click();
      await waitForSessionEnd();
      await expectExit(exit, 103, 10_000);
      await expect(page.getByTestId('status')).toHaveText('done', { timeout: 45_000 });
      const log = page.getByTestId('action-log');
      await expect(log).toContainText('Replanning (1/4)');
      await expect(log).toContainText('Replan: Retry OK');
      await expect(log).toContainText('xdotool click on "OK"');
      expect(mock.requests.length).toBeGreaterThanOrEqual(2);
      expect(mock.requests[0]).toContain('Click OK');
      expect(mock.requests[1]).toContain('You are replanning the remaining steps');
    } finally {
      await mock.close();
    }
  });
});
