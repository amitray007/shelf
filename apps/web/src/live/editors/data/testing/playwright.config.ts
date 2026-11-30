import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testMatch: '**/*.e2e.ts',
  workers: 1,
  timeout: 60_000,
  outputDir: '../../../../../test-results/live-data',
  use: { baseURL: process.env.SHELF_TEST_DATA_ORIGIN ?? 'http://127.0.0.1:43982', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
});
