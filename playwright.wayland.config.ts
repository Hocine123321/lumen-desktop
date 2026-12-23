import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-wayland',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
  outputDir: 'test-results-wayland'
});
