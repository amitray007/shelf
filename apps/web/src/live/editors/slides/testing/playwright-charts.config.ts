import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testMatch: 'charts.e2e.ts',
  workers: 1,
  timeout: 60_000,
  outputDir: '../../../../../test-results/live-slides',
  use: { baseURL: 'http://127.0.0.1:43891', colorScheme: 'dark', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
