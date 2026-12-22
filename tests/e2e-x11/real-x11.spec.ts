import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;

test.describe.serial('Lumen real X11 path', () => {
  test.beforeAll(async () => {
    app = await electron.launch({
      args: ['--no-sandbox', '.'],
      env: {
        ...process.env,
        LUMEN_E2E: '1',
        LUMEN_CAPTURE: 'screen',
        LUMEN_DRIVER: 'xdotool',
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

  test('captures the real X11 screen and types with xdotool', async ({}, testInfo) => {
    await page.getByTestId('start-capture').click();
    await expect(page.getByTestId('capture-mode')).toHaveText('screen');
    await expect(page.getByTestId('capture-preview')).toBeVisible();
    await expect(page.getByTestId('capture-status')).not.toContainText('Fixture desktop');

    await page.getByTestId('driver-smoke').click();
    await expect(page.getByTestId('scratch')).toHaveValue(/Lumen driver test/);
    await expect(page.getByTestId('action-log')).toContainText('xdotool type');

    await page.screenshot({ path: testInfo.outputPath('lumen-real-x11.png'), fullPage: true });
  });
});
