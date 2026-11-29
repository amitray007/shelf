import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testMatch: 'sealed-views.check.ts',
  outputDir: '../../../test-results/sealed-live-views',
  reporter: 'line',
  workers: 2,
  use: {
    baseURL: process.env.SHELF_SEALED_VIEWS_ORIGIN as string,
    colorScheme: 'dark',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
