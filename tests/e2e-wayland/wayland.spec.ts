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
let targetChild: ChildProcess | null = null;
let targetOutput = '';

function appendOutput(chunk: unknown): void {
  electronOutput = `${electronOutput}${String(chunk)}`.slice(-2500);
}

function appendTargetOutput(chunk: unknown): void {
  targetOutput = `${targetOutput}${String(chunk)}`.slice(-2000);
}

interface SwayNode {
  type?: string;
  name?: string | null;
  app_id?: string | null;
  shell?: string;
  visible?: boolean;
  focused?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  window_properties?: Record<string, unknown>;
  nodes?: SwayNode[];
  floating_nodes?: SwayNode[];
}

function collectSwayNodes(nodes: SwayNode[] | undefined, out: SwayNode[]): SwayNode[] {
  if (!Array.isArray(nodes)) return out;
  for (const node of nodes) {
    out.push(node);
    collectSwayNodes(node.nodes, out);
    collectSwayNodes(node.floating_nodes, out);
  }
  return out;
}

async function swayWindowNodes(): Promise<SwayNode[]> {
  const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_tree'], { timeout: 3000 });
  const tree = JSON.parse(stdout) as SwayNode;
  return collectSwayNodes([tree], []).filter(
    (node) =>
      node.type === 'con' &&
      (node.app_id !== undefined ||
        node.window_properties !== undefined ||
        node.shell !== undefined ||
        Boolean(node.name))
  );
}

function describeSwayNode(node: SwayNode): string {
  const rect = node.rect
    ? `${node.rect.x},${node.rect.y} ${node.rect.width}x${node.rect.height}`
    : 'no-rect';
  const shell = node.shell ? `/${node.shell}` : '';
  return `${node.name ?? '(unnamed)'} [${node.app_id ?? 'no-app-id'}${shell}] ${rect} ${
    node.visible === false ? 'hidden' : 'visible'
  }${node.focused ? ' focused' : ''}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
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
  const scratchValue = await page
    .getByTestId('scratch')
    .inputValue({ timeout: 500 })
    .catch(() => null);
  lines.push(`scratch value: ${JSON.stringify(scratchValue ?? '(not present)')}`);
  try {
    const windows = await swayWindowNodes();
    lines.push(`sway windows: ${windows.map(describeSwayNode).join(' | ') || '(none)'}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`sway windows: unavailable (${message})`);
  }
  try {
    const electronWindows = await withTimeout(
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((win) => ({
          title: win.getTitle(),
          visible: win.isVisible(),
          bounds: win.getBounds()
        }))
      ),
      2000,
      'electron windows'
    );
    lines.push(`electron windows: ${JSON.stringify(electronWindows)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`electron windows: unavailable (${message})`);
  }
  if (targetChild) {
    const exit = targetChild.exitCode ?? targetChild.signalCode ?? 'running';
    lines.push(`target state: ${String(exit)}`);
  }
  if (targetOutput.trim()) {
    lines.push('Target output:', targetOutput.trim());
  }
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
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    try {
      const windows = await swayWindowNodes();
      if (windows.some((node) => node.name === title)) {
        await execFileAsync('swaymsg', [`[title="${title}"] focus`], { timeout: 3000 });
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const focused = (await swayWindowNodes()).find((node) => node.name === title);
          if (focused?.focused) return;
          await wait(150);
        }
        return;
      }
    } catch {
      // Retry until sway reports the window.
    }
    await wait(200);
  }
  throw new Error(
    `The "${title}" window did not appear in sway.\n${await uiDiagnostics('target window wait timeout')}`
  );
}

function spawnWaylandTarget(): { child: ChildProcess; exit: Promise<number | null> } {
  const env: NodeJS.ProcessEnv = { ...process.env, GDK_BACKEND: 'wayland' };
  delete env.NO_AT_BRIDGE;
  env.GTK_MODULES = env.GTK_MODULES ? `${env.GTK_MODULES}:atk-bridge` : 'atk-bridge';
  const child = spawn('python3', [atspiScript], { stdio: ['ignore', 'pipe', 'pipe'], env });
  targetChild = child;
  targetOutput = '';
  child.stdout?.on('data', appendTargetOutput);
  child.stderr?.on('data', appendTargetOutput);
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
      args: ['--no-sandbox', '--ozone-platform=wayland', '.'],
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
    await page.getByTestId('app-mode-lab').click();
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
    try {
      await page
        .getByTestId('start-capture')
        .evaluate((element) => (element as HTMLButtonElement).click());
      await expect(page.getByTestId('capture-mode')).toHaveText('screen', { timeout: 25_000 });
      await expect(page.getByTestId('capture-preview')).toBeVisible();
      await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');
      await expect(page.getByTestId('perception-status')).toContainText('wayland');
      await expect(page.getByTestId('perception-status')).toContainText('display-media');
      await expect(page.getByTestId('perception-status')).toContainText('FPS');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}\n--- Live capture diagnostics ---\n${await uiDiagnostics('capture session')}`
      );
    }
  });

  test('targets and clicks a GTK Wayland window with ydotool', async () => {
    test.setTimeout(90_000);
    await expect
      .poll(
        async () =>
          (await swayWindowNodes()).some((node) => (node.name ?? '').includes('Lumen')),
        { timeout: 15_000 }
      )
      .toBe(true);
    const { exit } = spawnWaylandTarget();
    await focusTargetWindow('Lumen Wayland target');
    await wait(500);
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
    await expect(log).toContainText('ydotool click on "OK" (button, accessibility');
    const observation = page.getByTestId('observation');
    await expect(observation).toContainText('Lumen Wayland target');
    await expect(observation).not.toContainText('No active window detected');
  });

  test('types into the Lumen scratch field with ydotool', async () => {
    test.setTimeout(90_000);
    await page.getByTestId('scratch').fill('');
    await page.getByTestId('request-input').fill('Type "Lumen Wayland note"');
    try {
      await page
        .getByTestId('plan-run')
        .evaluate((element) => (element as HTMLButtonElement).click());
      await waitForSessionEnd();
      await expect(page.getByTestId('scratch')).toHaveValue('Lumen Wayland note', {
        timeout: 10_000
      });
    } catch (error) {
      await uiDiagnostics('type session failure');
      throw error;
    }
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('ydotool type');
    await expect(log).toContainText('Verified: scratch field shows "Lumen Wayland note"');
  });

  test('shows the highlight overlay without disturbing the tiled layout', async () => {
    test.setTimeout(90_000);
    try {
      await page
        .getByTestId('show-me')
        .evaluate((element) => (element as HTMLButtonElement).click());
      await waitForSessionEnd();
    } catch (error) {
      await uiDiagnostics('highlight session failure');
      throw error;
    }
    const log = page.getByTestId('action-log');
    await expect(log).toContainText('Highlight cleared.');
    await expect
      .poll(
        async () =>
          (await swayWindowNodes()).some(
            (node) => (node.name ?? '').includes('Lumen') && node.visible !== false
          ),
        { timeout: 10_000 }
      )
      .toBe(true);
  });
});
