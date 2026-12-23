import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Message, sessionBus, type MessageBus } from 'dbus-next';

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
  pid?: number;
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
  const pid = typeof node.pid === 'number' ? ` pid=${node.pid}` : '';
  return `${node.name ?? '(unnamed)'} [${node.app_id ?? 'no-app-id'}${shell}${pid}] ${rect} ${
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

async function dbusCall(
  bus: MessageBus,
  destination: string,
  objectPath: string,
  iface: string,
  member: string,
  signature = '',
  body: unknown[] = []
): Promise<unknown[]> {
  const message = new Message({ destination, path: objectPath, interface: iface, member, signature, body });
  const reply = await bus.call(message);
  return reply?.body ?? [];
}

async function atspiSummary(): Promise<string> {
  let helper: MessageBus | null = null;
  let bus: MessageBus | null = null;
  try {
    helper = sessionBus();
    const addressBody = await withTimeout(
      dbusCall(helper, 'org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress'),
      1500,
      'GetAddress'
    );
    const address = typeof addressBody[0] === 'string' ? addressBody[0].trim() : '';
    if (!address) return 'atspi: no accessibility bus address';
    bus = sessionBus({ busAddress: address });
    const a11yBus = bus;
    const rootBody = await withTimeout(
      dbusCall(
        a11yBus,
        'org.a11y.atspi.Registry',
        '/org/a11y/atspi/accessible/root',
        'org.a11y.atspi.Accessible',
        'GetChildren'
      ),
      2000,
      'registry GetChildren'
    );
    const apps = Array.isArray(rootBody[0]) ? (rootBody[0] as Array<[string, string]>) : [];
    const parts: string[] = [];
    for (const [dest, appPath] of apps.slice(0, 8)) {
      if (typeof dest !== 'string' || typeof appPath !== 'string') continue;
      let name = dest;
      try {
        const nameBody = await withTimeout(
          dbusCall(a11yBus, dest, appPath, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
            'org.a11y.atspi.Accessible',
            'Name'
          ]),
          1000,
          'app Name'
        );
        const variant = nameBody[0];
        if (variant && typeof variant === 'object' && 'value' in variant) {
          const value = (variant as { value: unknown }).value;
          if (typeof value === 'string' && value) name = value;
        }
      } catch {
        // Keep the bus name as the app label.
      }
      try {
        const kidsBody = await withTimeout(
          dbusCall(a11yBus, dest, appPath, 'org.a11y.atspi.Accessible', 'GetChildren'),
          1000,
          'app GetChildren'
        );
        const kids = Array.isArray(kidsBody[0]) ? (kidsBody[0] as Array<[string, string]>) : [];
        const summaries: string[] = [];
        for (const [kdest, kpath] of kids.slice(0, 4)) {
          if (typeof kdest !== 'string' || typeof kpath !== 'string') continue;
          let role = '?';
          let kname = '';
          try {
            const roleBody = await withTimeout(
              dbusCall(a11yBus, kdest, kpath, 'org.a11y.atspi.Accessible', 'GetRoleName'),
              800,
              'role'
            );
            if (typeof roleBody[0] === 'string') role = roleBody[0];
            const knameBody = await withTimeout(
              dbusCall(a11yBus, kdest, kpath, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [
                'org.a11y.atspi.Accessible',
                'Name'
              ]),
              800,
              'kid Name'
            );
            const variant = knameBody[0];
            if (variant && typeof variant === 'object' && 'value' in variant) {
              const value = (variant as { value: unknown }).value;
              if (typeof value === 'string') kname = value;
            }
          } catch {
            // Keep placeholder values for unreadable children.
          }
          let states = '?';
          let extents = '?';
          try {
            const stateBody = await withTimeout(
              dbusCall(a11yBus, kdest, kpath, 'org.a11y.atspi.Accessible', 'GetState'),
              800,
              'state'
            );
            const words = Array.isArray(stateBody[0])
              ? (stateBody[0] as unknown[]).filter(
                  (word): word is number => typeof word === 'number'
                )
              : [];
            const decoded: number[] = [];
            for (let index = 0; index < words.length * 32; index += 1) {
              if (((words[Math.floor(index / 32)] >>> (index % 32)) & 1) === 1) {
                decoded.push(index);
              }
            }
            states = decoded.join(',');
          } catch {
            // Leave states unknown.
          }
          try {
            const extentsBody = await withTimeout(
              dbusCall(a11yBus, kdest, kpath, 'org.a11y.atspi.Component', 'GetExtents', 'u', [0]),
              800,
              'extents'
            );
            extents = JSON.stringify(extentsBody);
          } catch {
            // Leave extents unknown.
          }
          summaries.push(
            `${kname || '(unnamed)'}:${role} states=${states} extents=${extents}`
          );
        }
        parts.push(`${name} [${kids.length} kids: ${summaries.join(', ')}]`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        parts.push(`${name} [children failed: ${message}]`);
      }
    }
    return `atspi apps (${apps.length}): ${parts.join(' | ') || '(none)'}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `atspi: unavailable (${message})`;
  } finally {
    try {
      bus?.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      helper?.disconnect();
    } catch {
      // Already disconnected.
    }
  }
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
  try {
    const { stdout } = await execFileAsync(
      'gsettings',
      ['get', 'org.gnome.desktop.interface', 'toolkit-accessibility'],
      { timeout: 2000 }
    );
    lines.push(`toolkit-accessibility: ${stdout.trim()}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`toolkit-accessibility: unavailable (${message})`);
  }
  lines.push(await atspiSummary());
  try {
    const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_workspaces'], {
      timeout: 3000
    });
    const workspaces = JSON.parse(stdout) as Array<{
      name?: string;
      layout?: string;
      visible?: boolean;
      focused?: boolean;
    }>;
    lines.push(
      `sway workspaces: ${
        workspaces
          .map(
            (workspace) =>
              `${workspace.name ?? '?'}(${workspace.layout ?? '?'}${workspace.visible ? ',visible' : ''}${workspace.focused ? ',focused' : ''})`
          )
          .join(' | ') || '(none)'
      }`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`sway workspaces: unavailable (${message})`);
  }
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
  try {
    mkdirSync('test-results-wayland', { recursive: true });
    const shotPath = 'test-results-wayland/grim-desktop.png';
    await execFileAsync('grim', [shotPath], { timeout: 5000 });
    const { stdout } = await execFileAsync('tesseract', [shotPath, 'stdout'], {
      timeout: 10_000
    });
    lines.push(`grim OCR: ${stdout.replace(/\s+/g, ' ').trim().slice(0, 600) || '(none)'}`);
    const psm11 = await execFileAsync('tesseract', [shotPath, 'stdout', '--psm', '11'], {
      timeout: 10_000
    }).catch(() => ({ stdout: '' }));
    lines.push(
      `grim psm11 OCR: ${psm11.stdout.replace(/\s+/g, ' ').trim().slice(0, 400) || '(none)'}`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`grim OCR: unavailable (${message})`);
  }
  try {
    const preview = await page.evaluate(() => {
      const img = document.querySelector(
        'img[data-testid="capture-preview"]'
      ) as HTMLImageElement | null;
      return img ? { src: img.src, width: img.naturalWidth, height: img.naturalHeight } : null;
    });
    if (preview && preview.src.startsWith('data:image/')) {
      mkdirSync('test-results-wayland', { recursive: true });
      const previewPath = 'test-results-wayland/preview.jpg';
      writeFileSync(
        previewPath,
        Buffer.from(preview.src.slice(preview.src.indexOf(',') + 1), 'base64')
      );
      const { stdout } = await execFileAsync('tesseract', [previewPath, 'stdout'], {
        timeout: 10_000
      });
      lines.push(
        `preview ${preview.width}x${preview.height} OCR: ${stdout.replace(/\s+/g, ' ').trim().slice(0, 600) || '(none)'}`
      );
    } else {
      lines.push('preview: none');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`preview OCR: unavailable (${message})`);
  }
  try {
    const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_inputs'], {
      timeout: 3000
    });
    const inputs = JSON.parse(stdout) as Array<{
      identifier?: string;
      name?: string;
      type?: string;
      libinput?: { accel_speed?: number; accel_profile?: string };
    }>;
    lines.push(
      `sway inputs: ${
        inputs
          .map(
            (input) =>
              `${input.type ?? '?'}:${input.name ?? input.identifier ?? '?'}${
                input.libinput
                  ? `(accel=${input.libinput.accel_profile ?? '?'},speed=${input.libinput.accel_speed ?? '?'})`
                  : ''
              }`
          )
          .join(' | ') || '(none)'
      }`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`sway inputs: unavailable (${message})`);
  }
  let seatName = 'seat0';
  try {
    const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_seats'], {
      timeout: 3000
    });
    const seats = JSON.parse(stdout) as Array<{
      name?: string;
      capabilities?: number;
      devices?: Array<{ name?: string; type?: string }>;
    }>;
    if (seats[0]?.name) seatName = seats[0].name;
    lines.push(
      `sway seats: ${
        seats
          .map(
            (seat) =>
              `${seat.name ?? '?'}(caps=${seat.capabilities ?? 0},${
                (seat.devices ?? [])
                  .map((device) => `${device.type ?? '?'}:${device.name ?? '?'}`)
                  .join('+') || 'no-devices'
              })`
          )
          .join(' | ') || '(none)'
      }`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`sway seats: unavailable (${message})`);
  }
  try {
    const raw = await readFile('/proc/bus/input/devices', 'utf8');
    const devices = raw
      .split(/\n\n+/)
      .map((block) => {
        const name = /N: Name="([^"]*)"/.exec(block)?.[1] ?? '';
        const handlers = /H: Handlers=(.*)/.exec(block)?.[1] ?? '';
        return name ? `${name} [${handlers.trim()}]` : '';
      })
      .filter(Boolean);
    lines.push(`input devices: ${devices.join(' | ') || '(none)'}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`input devices: unavailable (${message})`);
  }
  try {
    const entries = readdirSync('/dev/input').map((entry) => {
      try {
        const info = statSync(path.join('/dev/input', entry));
        return `${entry}:${(info.mode & 0o777).toString(8)}`;
      } catch {
        return entry;
      }
    });
    lines.push(`/dev/input: ${entries.join(' ') || '(none)'}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lines.push(`/dev/input: unavailable (${message})`);
  }
  if (targetChild && targetChild.exitCode === null) {
    try {
      await execFileAsync('ydotool', ['mousemove', '--absolute', '-x', '640', '-y', '71'], {
        timeout: 3000
      });
      await wait(300);
      await execFileAsync('swaymsg', [`seat ${seatName} cursor press button1`], {
        timeout: 3000
      });
      await execFileAsync('swaymsg', [`seat ${seatName} cursor release button1`], {
        timeout: 3000
      });
      await wait(500);
      if (targetChild.exitCode === null) {
        lines.push('ydotool move + sway click at 640,71: target still running');
        await execFileAsync('swaymsg', [`seat ${seatName} cursor set 640 71`], {
          timeout: 3000
        });
        await execFileAsync('swaymsg', [`seat ${seatName} cursor press button1`], {
          timeout: 3000
        });
        await execFileAsync('swaymsg', [`seat ${seatName} cursor release button1`], {
          timeout: 3000
        });
        await wait(500);
        lines.push(
          `sway cursor set + click at 640,71: target ${
            targetChild.exitCode === null ? 'still running' : `exit=${targetChild.exitCode}`
          }`
        );
      } else {
        lines.push(`ydotool move + sway click at 640,71: target exit=${targetChild.exitCode}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lines.push(`sway/ydotool click probe failed: ${message}`);
    }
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
    await expect(log).toContainText('ydotool click on "OK"');
    await expect(page.getByTestId('observation')).toContainText('Lumen Wayland target');
  });
});
