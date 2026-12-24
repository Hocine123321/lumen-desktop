import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;

interface MockProviderRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startMockProvider(): Promise<{
  baseUrl: string;
  requests: MockProviderRequest[];
  close: () => Promise<void>;
}> {
  const requests: MockProviderRequest[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: Buffer | string) => {
      raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: raw
      });
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Click OK',
                  summary: 'Click the OK button and verify the screen changed.',
                  warnings: [],
                  steps: [
                    {
                      kind: 'click',
                      label: 'Click OK',
                      target: { role: 'button', label: 'OK', exact: true },
                      requiresApproval: false,
                      risk: 'low',
                      verification: { kind: 'changed', timeoutMs: 1500 }
                    }
                  ]
                })
              }
            }
          ]
        })
      );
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
    await expect(page.getByTestId('app-mode-product')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('app-mode-lab').click();
    await expect(page.getByTestId('app-mode-lab')).toHaveAttribute('aria-pressed', 'true');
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
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('gemini-key').fill('');
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('settings-save-status')).toContainText('Settings saved.');
    await page.getByTestId('nav-session').click();
    await expect(page.getByTestId('action-log')).toContainText('Settings saved.');

    await page.getByTestId('provider-select').selectOption('gemini');
    await expect(page.getByTestId('show-me')).toBeHidden();
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('error')).toContainText('Gemini API key is required');
    await expect(page.getByTestId('status')).toHaveText('error');
    await expect(page.getByTestId('action-log')).toContainText('Gemini API key is required');
  });

  test('shows a clear error when voice steering has no Gemini key', async () => {
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('gemini-key').fill('');
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('settings-save-status')).toContainText('Settings saved.');
    await page.getByTestId('nav-session').click();

    await expect(page.getByTestId('voice-status')).toHaveText('Idle');
    await expect(page.getByTestId('push-to-talk')).toContainText('Hold to talk');
    await page.getByTestId('voice-continuous').click();
    await expect(page.getByTestId('voice-error')).toContainText(
      'Gemini API key is required for voice steering.'
    );
    await expect(page.getByTestId('voice-status')).toHaveText('Error');
    await expect(page.getByTestId('action-log')).toContainText(
      'Gemini API key is required for voice steering.'
    );
    await expect(page.getByTestId('voice-continuous')).toHaveAttribute('aria-pressed', 'false');
    await page.getByTestId('voice-stop').click();
    await expect(page.getByTestId('voice-status')).toHaveText('Idle');
    await expect(page.getByTestId('voice-error')).toHaveCount(0);

    const pushToTalk = page.getByTestId('push-to-talk');
    await pushToTalk.hover();
    await page.mouse.down();
    await expect(page.getByTestId('voice-status')).toHaveText('Error');
    await page.mouse.up();
    await expect(pushToTalk).toContainText('Hold to talk');
    await page.getByTestId('voice-stop').click();
    await expect(page.getByTestId('voice-status')).toHaveText('Idle');
  });

  test('shows clear errors when the OpenCode provider has no key', async () => {
    await page.getByTestId('nav-settings').click();
    await expect(page.getByTestId('opencode-key')).toBeVisible();
    await page.getByTestId('opencode-key').fill('');
    await page.getByTestId('opencode-model').fill('qwen3.8-omni-flash');
    await page.getByTestId('save-settings').click();
    await expect(page.getByTestId('settings-save-status')).toContainText('Settings saved.');

    await page.getByTestId('opencode-refresh-models').click();
    await expect(page.getByTestId('opencode-models-error')).toContainText(
      'OpenCode API key is required to refresh models.'
    );

    await page.getByTestId('nav-session').click();
    await page.getByTestId('provider-select').selectOption('opencode');
    await page.getByTestId('request-input').fill('Click OK');
    await page.getByTestId('plan-run').click();
    await expect(page.getByTestId('error')).toContainText('OpenCode API key is required');
    await expect(page.getByTestId('status')).toHaveText('error');
    await expect(page.getByTestId('action-log')).toContainText(
      'OpenCode API key is required for the live provider.'
    );
  });

  test('adds, tests, selects, edits, and deletes a custom provider profile', async () => {
    const mock = await startMockProvider();
    try {
      await page.getByTestId('nav-settings').click();
      await page.getByTestId('custom-provider-add').click();
      await page.getByTestId('custom-provider-name').fill('Local test planner');
      await page.getByTestId('custom-provider-base-url').fill('not a url');
      await page.getByTestId('custom-provider-model').fill('local-model');
      await page.getByTestId('custom-provider-test').click();
      await expect(page.getByTestId('custom-provider-test-result')).toContainText(
        'Enter a valid http(s) base URL for the custom provider.'
      );
      expect(mock.requests).toHaveLength(0);

      await page.getByTestId('custom-provider-base-url').fill(mock.baseUrl);
      await expect(page.getByTestId('custom-provider-endpoint-preview')).toContainText(
        `${mock.baseUrl}/chat/completions`
      );
      await page
        .getByTestId('custom-provider-base-url')
        .fill(`${mock.baseUrl}/chat/completions`);
      await expect(page.getByTestId('custom-provider-endpoint-preview')).toContainText(
        'Full endpoint detected'
      );
      await page.getByTestId('custom-provider-api-key').fill('custom-secret-key');
      await page.getByTestId('custom-provider-format').selectOption('openai');
      await page.getByTestId('custom-provider-headers').fill('X-Test: local-header');
      await page.getByTestId('custom-provider-test').click();
      await expect(page.getByTestId('custom-provider-test-result')).toContainText(
        'Connection succeeded'
      );
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0].url).toBe('/v1/chat/completions');
      expect(mock.requests[0].headers.authorization).toBe('Bearer custom-secret-key');
      expect(mock.requests[0].headers['x-test']).toBe('local-header');
      const testBody = JSON.parse(mock.requests[0].body) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      expect(testBody.model).toBe('local-model');
      expect(testBody.messages[0].content).toBe('Reply with OK.');

      await page.getByTestId('custom-provider-save').click();
      await expect(page.getByTestId('custom-provider-row')).toContainText('Local test planner');
      await page.getByTestId('custom-provider-row').getByTestId('custom-provider-use').click();
      await expect(page.getByTestId('custom-provider-row')).toContainText('in use');
      await page.getByTestId('save-settings').click();
      await expect(page.getByTestId('settings-save-status')).toContainText('Settings saved.');
      await page.getByTestId('nav-session').click();
      await page.getByTestId('provider-select').selectOption('custom');

      await page.getByTestId('request-input').fill('Click OK');
      await page.getByTestId('plan-run').click();
      await expect(page.getByTestId('action-log')).toContainText(
        'Planning with custom provider (text-only)'
      );
      await expect(page.getByTestId('action-log')).toContainText('Plan: Click OK');
      await expect(page.getByTestId('action-log')).toContainText('fixture: would click on "OK"');
      await expect(page.getByTestId('status')).toHaveText('done');
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[1].url).toBe('/v1/chat/completions');
      const planBody = JSON.parse(mock.requests[1].body) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      expect(planBody.model).toBe('local-model');
      expect(planBody.messages[0].content).toContain('User request: Click OK');
      expect(planBody.messages[0].content).toContain('Fixture desktop');
      expect(planBody.messages[0].content).toContain('"label":"Scratch field"');

      await page.getByTestId('nav-settings').click();
      const row = page
        .getByTestId('custom-provider-row')
        .filter({ hasText: 'Local test planner' });
      await row.getByTestId('custom-provider-edit').click();
      await page.getByTestId('custom-provider-name').fill('Edited planner');
      await page.getByTestId('custom-provider-save').click();
      await expect(
        page.getByTestId('custom-provider-row').filter({ hasText: 'Edited planner' })
      ).toBeVisible();

      await page
        .getByTestId('custom-provider-row')
        .filter({ hasText: 'Edited planner' })
        .getByTestId('custom-provider-delete')
        .click();
      await expect(page.getByTestId('custom-provider-empty')).toBeVisible();
      await expect(page.getByTestId('custom-provider-row')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  test('offers quick setup, example tasks, and unsaved-change feedback', async () => {
    await page.getByTestId('nav-session').click();
    await page.getByTestId('request-input').fill('');
    await page.getByTestId('provider-select').selectOption('gemini');
    await expect(page.getByTestId('setup-guide')).toBeVisible();
    await expect(page.getByTestId('task-suggestion-show-me')).toBeVisible();
    await page.getByTestId('task-suggestion-show-me').click();
    await expect(page.getByTestId('request-input')).toHaveValue(
      'Show me where to click on this screen.'
    );
    await page.getByTestId('setup-try-offline').click();
    await expect(page.getByTestId('setup-guide')).toBeHidden();

    await page.getByTestId('nav-settings').click();
    await expect(page.getByTestId('gemini-key')).toHaveAttribute('type', 'password');
    await page.getByTestId('gemini-key-toggle').click();
    await expect(page.getByTestId('gemini-key')).toHaveAttribute('type', 'text');
    await page.getByTestId('gemini-key').fill('test-key');
    await expect(page.getByTestId('settings-save-status')).toContainText('Unsaved changes');
  });

  test('opens Tests & logs, counts click-target clicks, and streams diagnostic logs', async () => {
    await page.getByTestId('nav-tests').click();
    await expect(page.getByTestId('tests-logs-panel')).toBeVisible();
    await expect(page.getByTestId('real-test-planner')).toBeVisible();
    const target = page.getByTestId('real-test-click-target');
    await expect(target).toHaveAttribute('data-click-count', '0');
    await target.click();
    await target.click();
    await expect(target).toHaveAttribute('data-click-count', '2');
    await expect(page.getByTestId('real-test-click-count')).toContainText('2 clicks');
    await expect(page.getByTestId('diagnostics-list')).toBeVisible();
    await expect(page.getByTestId('diagnostics-list').locator('.diag-entry').first()).toBeVisible();
    await expect(page.getByTestId('logs-level-filter')).toBeVisible();
    await expect(page.getByTestId('logs-search')).toBeVisible();
    await page.getByTestId('nav-session').click();
    await expect(page.getByTestId('status')).toBeVisible();
  });

  test('splits the app into product and lab modes', async () => {
    await page.getByTestId('app-mode-product').click();
    await expect(page.getByTestId('app-mode-product')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('nav-tests')).toHaveCount(0);
    await expect(page.getByTestId('show-me')).toHaveCount(0);
    await expect(page.getByTestId('observation')).toHaveCount(0);
    await expect(page.getByTestId('lab-mode-note')).toHaveCount(0);
    await expect(page.getByTestId('driver-smoke')).toHaveCount(0);
    await expect(page.getByTestId('action-log')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('lumen.appMode'))).toBe('product');

    await page.getByTestId('app-mode-lab').click();
    await expect(page.getByTestId('app-mode-lab')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('nav-tests')).toBeVisible();
    await expect(page.getByTestId('show-me')).toBeVisible();
    await expect(page.getByTestId('lab-mode-note')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('lumen.appMode'))).toBe('lab');
  });
});
