import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testMatch: 'live-dashboard.e2e.ts',
  outputDir: '../../../test-results/live-dashboard',
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL: process.env.SHELF_LIVE_DASHBOARD_ORIGIN ?? 'http://127.0.0.1:43907',
    colorScheme: 'dark',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
