import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;

test.describe.serial('Lumen prototype vertical slice', () => {
  test.beforeAll(async () => {
    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'fixture',
        LUMEN_DRIVER: 'fixture',
        LUMEN_DISABLE_GLOBAL_SHORTCUTS: '1'
      }
    });
    page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect(page.getByTestId('status')).toHaveText(/idle/i);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test('capture preview, scripted plan, typing, and approval', async (_fixtures, testInfo) => {
    await page.getByTestId('start-capture').click();
    await expect(page.getByTestId('capture-preview')).toBeVisible();
    await expect(page.getByTestId('capture-status')).toContainText('Fixture desktop');

    await page.getByTestId('show-me').click();
    await expect(page.getByTestId('action-log')).toContainText('Plan: Show me where to click');
    await expect(page.getByTestId('status')).toHaveText('done');

    await page.getByTestId('type-note').click();
    await expect(page.getByTestId('action-log')).toContainText('Driver: type "Hello from Lumen"');
    await expect(page.getByTestId('status')).toHaveText('done');

    await page.getByTestId('approval-demo').click();
    await expect(page.getByTestId('approval-modal')).toBeVisible();
    await page.getByTestId('approve').click();
    await expect(page.getByTestId('action-log')).toContainText('Approved: Send the prepared message');
    await expect(page.getByTestId('status')).toHaveText('done');
    await page.screenshot({ path: testInfo.outputPath('lumen-prototype.png'), fullPage: true });
  });

  test('prompt-injection warning and deny path', async () => {
    await page.getByTestId('prompt-injection-demo').click();
    await expect(page.getByTestId('approval-modal')).toBeVisible();
    await expect(page.getByTestId('plan-warning')).toContainText('Possible prompt injection');
    await page.getByTestId('deny').click();
    await expect(page.getByTestId('action-log')).toContainText('Denied. No send or delete action ran.');
    await expect(page.getByTestId('status')).toHaveText('stopped');
  });

  test('driver smoke test writes to the scratch field', async () => {
    await page.getByTestId('driver-smoke').click();
    await expect(page.getByTestId('scratch')).toHaveValue(/Lumen driver test/);
    await expect(page.getByTestId('action-log')).toContainText('fixture: would type');
  });

  test('start and stop controls work', async () => {
    await page.getByTestId('start-session').click();
    await expect(page.getByTestId('status')).toHaveText('listening');
    await page.getByTestId('stop-session').click();
    await expect(page.getByTestId('status')).toHaveText('stopped');
    await expect(page.getByTestId('action-log')).toContainText('Stopped by user');
  });
});
