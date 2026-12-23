import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let app: ElectronApplication;
let page: Page;
let atspiScript = '';
const children: ChildProcess[] = [];
let electronOutput = '';

function appendOutput(chunk: unknown): void {
  electronOutput = `${electronOutput}${String(chunk)}`.slice(-2500);
}

async function uiDiagnostics(label: string): Promise<string> {
  const ids = [
    'status',
    'error',
    'observation',
    'action-log',
    'capture-mode',
    'capture-status',
    'perception-status',
    'perception-notice'
  ];
  const lines: string[] = [label];
  for (const id of ids) {
    const text = await page
      .getByTestId(id)
      .first()
      .textContent({ timeout: 500 })
      .catch(() => null);
    lines.push(`${id}: ${text?.trim() ?? '(not present)'}`);
  }
  const startDisabled = await page
    .getByTestId('start-capture')
    .isDisabled()
    .catch(() => null);
  lines.push(`start-capture disabled: ${String(startDisabled)}`);
  if (electronOutput.trim()) {
    lines.push('Electron output:', electronOutput.trim());
  }
  const text = lines.join('\n');
  try {
    mkdirSync('test-results-wayland', { recursive: true });
    writeFileSync('test-results-wayland/live-diagnostics.txt', `${text}\n`);
  } catch {
    // Diagnostics are best-effort.
  }
  return text;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function focusTargetWindow(title: string): Promise<void> {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    try {
      await execFileAsync('swaymsg', [`[title="${title}"] focus`], { timeout: 3000 });
      return;
    } catch {
      await wait(200);
    }
  }
}

function spawnWaylandTarget(): { child: ChildProcess; exit: Promise<number | null> } {
  const env: NodeJS.ProcessEnv = { ...process.env, GDK_BACKEND: 'wayland' };
  delete env.NO_AT_BRIDGE;
  env.GTK_MODULES = env.GTK_MODULES ? `${env.GTK_MODULES}:atk-bridge` : 'atk-bridge';
  const child = spawn('python3', [atspiScript], { stdio: 'ignore', env });
  children.push(child);
  return { child, exit: childExit(child) };
}

async function expectExit(
  exitPromise: Promise<number | null>,
  expectedCode: number,
  timeoutMs = 8000
): Promise<void> {
  const result = await Promise.race([
    exitPromise,
    wait(timeoutMs).then(() => 'timeout' as const)
  ]);
  expect(result).toBe(expectedCode);
}

async function waitForSessionEnd(): Promise<void> {
  try {
    await expect(page.getByTestId('status')).toHaveText(/done|error/, { timeout: 45_000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\n--- Wayland UI state ---\n${await uiDiagnostics('session wait timeout')}`
    );
  }
  const status = (await page.getByTestId('status').textContent())?.trim();
  if (status === 'done') return;
  throw new Error(
    `Wayland session ended with "${status ?? 'unknown'}"\n${await uiDiagnostics('session ended with error')}`
  );
}

test.describe.serial('Lumen native Wayland session', () => {
  test.beforeAll(async () => {
    atspiScript = path.join(tmpdir(), `lumen-wayland-target-${process.pid}.py`);
    writeFileSync(
      atspiScript,
      [
        'import gi',
        'gi.require_version("Gtk", "3.0")',
        'from gi.repository import Gtk',
        '',
        'class WaylandTarget(Gtk.Window):',
        '    def __init__(self):',
        '        super().__init__(title="Lumen Wayland target")',
        '        self.set_default_size(360, 160)',
        '        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)',
        '        box.set_border_width(24)',
        '        self.add(box)',
        '        label = Gtk.Label(label="Lumen Wayland target")',
        '        box.pack_start(label, False, False, 0)',
        '        button = Gtk.Button(label="OK")',
        '        button.connect("clicked", self.on_ok)',
        '        box.pack_start(button, False, False, 0)',
        '        self.connect("destroy", Gtk.main_quit)',
        '        self.show_all()',
        '    def on_ok(self, _button):',
        '        Gtk.main_quit()',
        '',
        'window = WaylandTarget()',
        'Gtk.main()',
        ''
      ].join('\n')
    );

    if (!process.env.WAYLAND_DISPLAY) {
      throw new Error('WAYLAND_DISPLAY is required for the Wayland e2e run.');
    }
    if (!process.env.YDOTOOL_SOCKET) {
      throw new Error('YDOTOOL_SOCKET is required for the Wayland e2e run.');
    }

    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_PLATFORM: 'wayland',
        LUMEN_CAPTURE: 'screen',
        LUMEN_DRIVER: 'ydotool',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        LUMEN_UPDATE_DISABLED: '1',
        LUMEN_USER_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'lumen-wayland-e2e-')),
        LIBGL_ALWAYS_SOFTWARE: '1',
        GEMINI_API_KEY: ''
      }
    });
    app.process().stdout?.on('data', appendOutput);
    app.process().stderr?.on('data', appendOutput);
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
    await expect(page.getByTestId('show-me')).toBeVisible({ timeout: 20_000 });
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

  test('captures the Wayland desktop through the PipeWire portal', async () => {
    await page
      .getByTestId('start-capture')
      .evaluate((element) => (element as HTMLButtonElement).click());
    try {
      await expect(page.getByTestId('capture-mode')).toHaveText('screen', { timeout: 25_000 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}\n--- Live capture diagnostics ---\n${await uiDiagnostics('capture startup')}`
      );
    }
    await expect(page.getByTestId('capture-preview')).toBeVisible();
    await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');
    await expect(page.getByTestId('perception-status')).toContainText('wayland');
    await expect(page.getByTestId('perception-status')).toContainText('display-media');
    await expect(page.getByTestId('perception-status')).toContainText('FPS');
  });

  test('targets and clicks a GTK Wayland window with ydotool', async () => {
    test.setTimeout(90_000);
    const { exit } = spawnWaylandTarget();
    await wait(2500);
    await focusTargetWindow('Lumen Wayland target');
    await wait(400);
    await page.getByTestId('request-input').fill('Click OK', { force: true });
    try {
      await page
        .getByTestId('plan-run')
        .evaluate((element) => (element as HTMLButtonElement).click());
      await waitForSessionEnd();
      await expectExit(exit, 0, 10_000);
    } catch (error) {
      await uiDiagnostics('click session failure');
      throw error;
    }
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('ydotool click on "OK"');
    await expect(page.getByTestId('observation')).toContainText('Lumen Wayland target');
  });
});
