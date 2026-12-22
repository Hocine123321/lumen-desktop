import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-x11',
  timeout: 60_000,
  expect: { timeout: 12_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
  outputDir: 'test-results-x11'
});
