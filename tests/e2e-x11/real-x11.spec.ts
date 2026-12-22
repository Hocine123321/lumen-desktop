import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let app: ElectronApplication;
let page: Page;
const children: ChildProcess[] = [];
let xmessageFontArgs: string[] = [];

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

async function findXmessageWindow(): Promise<string> {
  const end = Date.now() + 9000;
  while (Date.now() < end) {
    for (const args of [
      ['search', '--onlyvisible', '--class', 'Xmessage'],
      ['search', '--onlyvisible', '--classname', 'xmessage'],
      ['search', '--onlyvisible', '--name', 'xmessage']
    ]) {
      try {
        const out = await xdotool(args);
        const ids = out.trim().split(/\r?\n/).filter(Boolean);
        if (ids.length > 0) return ids[ids.length - 1];
      } catch {
        // Try the other search below.
      }
    }
    await wait(200);
  }
  throw new Error('xmessage window was not found with xdotool.');
}

function spawnXmessage(): { exit: Promise<number | null> } {
  const child = spawn(
    'xmessage',
    [
      ...xmessageFontArgs,
      '-buttons',
      'Send:101,Delete:102,OK:103',
      'Lumen X11 target window'
    ],
    { stdio: 'ignore' }
  );
  children.push(child);
  const exit = new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once('exit', (code) => finish(code));
    child.once('error', () => finish(null));
  });
  return { exit };
}

async function resolveXmessageFont(): Promise<string[]> {
  const candidates = [
    '-misc-fixed-medium-r-normal--20-200-75-75-c-100-iso10646-1',
    '-misc-fixed-medium-r-normal--24-240-75-75-c-120-iso10646-1',
    '10x20',
    '12x24'
  ];
  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync('xlsfonts', ['-fn', candidate], {
        timeout: 3000
      });
      if (String(stdout).trim()) {
        return ['-xrm', `*font: ${candidate}`];
      }
    } catch {
      // Try the next larger font.
    }
  }
  return [];
}

async function openTargetWindow(): Promise<{ exit: Promise<number | null> }> {
  const { exit } = spawnXmessage();
  const id = await findXmessageWindow();
  await xdotool(['windowmove', id, '10', '10']);
  await xdotool(['windowraise', id]).catch(() => undefined);
  await xdotool(['windowactivate', id]).catch(() => undefined);
  await wait(450);
  return { exit };
}

async function expectExit(
  exitPromise: Promise<number | null>,
  expectedCode: number
): Promise<void> {
  const result = await Promise.race([
    exitPromise,
    wait(5000).then(() => 'timeout' as const)
  ]);
  expect(result).toBe(expectedCode);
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
    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'screen',
        LUMEN_DRIVER: 'xdotool',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        GEMINI_API_KEY: ''
      }
    });
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
    await expect(page.getByTestId('show-me')).toBeVisible({ timeout: 15_000 });
    xmessageFontArgs = await resolveXmessageFont();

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
    await wait(1300);
    await expect(page.getByTestId('capture-mode')).toHaveText('screen');
    await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');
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
});
