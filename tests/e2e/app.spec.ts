import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;

test.describe.serial('Lumen session with the scripted fixture', () => {
  test.beforeAll(async () => {
    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'fixture',
        LUMEN_DRIVER: 'fixture',
        LUMEN_PROVIDER: 'scripted',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1',
        LUMEN_UPDATE_DISABLED: '1',
        LUMEN_USER_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'lumen-e2e-')),
        GEMINI_API_KEY: '',
        OPENCODE_API_KEY: ''
      }
    });
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
    await expect(page.getByTestId('show-me')).toBeVisible();
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('capture preview, scripted highlight, and planning', async ({}, testInfo) => {
    await page.getByTestId('start-capture').click();
    await expect(page.getByTestId('capture-preview')).toBeVisible();
    await expect(page.getByTestId('capture-status')).toContainText('Fixture desktop');
    await expect(page.getByTestId('capture-mode')).toHaveText('fixture');

    await page.getByTestId('show-me').click();
    await expect(page.getByTestId('action-log')).toContainText('Plan: Show me where to click');
    await expect(page.getByTestId('action-log')).toContainText('Highlight shown at the screen center.');
    await expect(page.getByTestId('status')).toHaveText('done');

    await page.getByTestId('mode-select').selectOption('drive');
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('observation')).toBeVisible();
    await expect(page.getByTestId('observation')).toContainText('Fixture observation for tests');
    await expect(page.getByTestId('action-log')).toContainText('Plan: Click OK');
    await expect(page.getByTestId('action-log')).toContainText('fixture: would click on "OK"');
    await expect(page.getByTestId('action-log')).toContainText('Verified: screen changes (fixture)');
    await expect(page.getByTestId('status')).toHaveText('done');
    await page.screenshot({ path: testInfo.outputPath('lumen-fixture-session.png'), fullPage: true });
  });

  test('type-note and driver smoke write to the scratch field', async () => {
    await page.getByTestId('mode-select').selectOption('drive');

    await page.getByTestId('type-note').click();
    await expect(page.getByTestId('scratch')).toHaveValue('Hello from Lumen');
    await expect(page.getByTestId('action-log')).toContainText('fixture: would type "Hello from Lumen"');
    await expect(page.getByTestId('action-log')).toContainText(
      'Verified: scratch field shows "Hello from Lumen"'
    );
    await expect(page.getByTestId('plan')).toContainText('Target: text field "Scratch field" in Lumen');
    await expect(page.getByTestId('plan')).toContainText('Verified');
    await expect(page.getByTestId('status')).toHaveText('done');

    await page.getByTestId('driver-smoke').click();
    await expect(page.getByTestId('scratch')).toHaveValue(/Hello from Lumen Lumen driver test/);
    await expect(page.getByTestId('action-log')).toContainText('fixture: would type "Lumen driver test"');
  });

  test('approval modal gates send and executes after approve', async () => {
    await page.getByTestId('approval-demo').click();
    await expect(page.getByTestId('approval-modal')).toBeVisible();
    await expect(page.getByTestId('approval-modal')).toContainText('Send the prepared message');
    await expect(page.getByTestId('approval-target')).toContainText('Return');
    await expect(page.getByTestId('status')).toHaveText('awaiting approval');

    await page.getByTestId('approve').click();
    await expect(page.getByTestId('action-log')).toContainText('Approved: Send the prepared message');
    await expect(page.getByTestId('action-log')).toContainText('fixture: key (Return)');
    await expect(page.getByTestId('action-log')).toContainText('Verified: screen changes (fixture)');
    await expect(page.getByTestId('status')).toHaveText('done');
  });

  test('prompt-injection warning and deny path', async () => {
    await page.getByTestId('prompt-injection-demo').click();
    await expect(page.getByTestId('approval-modal')).toBeVisible();
    await expect(page.getByTestId('plan-warning')).toContainText('Possible prompt injection');
    await page.getByTestId('deny').click();
    await expect(page.getByTestId('action-log')).toContainText('Denied. No send or delete action ran.');
    await expect(page.getByTestId('status')).toHaveText('stopped');
    await expect(page.getByTestId('approval-modal')).toBeHidden();
  });

  test('stop halts an awaiting-approval session', async () => {
    await page.getByTestId('request-input').fill('Send');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('approval-modal')).toBeVisible();
    await expect(page.getByTestId('approval-target')).toContainText('Resolved target: Send');
    await page.getByTestId('stop-session-modal').click();
    await expect(page.getByTestId('status')).toHaveText('stopped');
    await expect(page.getByTestId('approval-modal')).toBeHidden();
    await expect(page.getByTestId('action-log')).toContainText('Stopped by user');
  });

  test('shows a clear error state when the live provider has no key', async () => {
    await page.getByTestId('gemini-key').fill('');
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('action-log')).toContainText('Settings saved.');

    await page.getByTestId('provider-select').selectOption('gemini');
    await expect(page.getByTestId('show-me')).toBeHidden();
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('error')).toContainText('Gemini API key is required');
    await expect(page.getByTestId('status')).toHaveText('error');
    await expect(page.getByTestId('action-log')).toContainText('Gemini API key is required');
  });

  test('shows clear errors when the OpenCode provider has no key', async () => {
    await page.getByTestId('provider-select').selectOption('opencode');
    await expect(page.getByTestId('opencode-key')).toBeVisible();
    await page.getByTestId('opencode-key').fill('');
    await page.getByTestId('opencode-model').fill('qwen3.8-omni-flash');
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('action-log')).toContainText('Settings saved.');
    await page.getByTestId('provider-select').selectOption('opencode');

    await page.getByTestId('opencode-refresh-models').click();
    await expect(page.getByTestId('opencode-models-error')).toContainText(
      'OpenCode API key is required to refresh models.'
    );

    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('error')).toContainText('OpenCode API key is required');
    await expect(page.getByTestId('status')).toHaveText('error');
    await expect(page.getByTestId('action-log')).toContainText(
      'OpenCode API key is required for the live provider.'
    );
  });
});
