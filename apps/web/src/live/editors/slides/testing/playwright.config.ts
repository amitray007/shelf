import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:43890';

export default defineConfig({
  testMatch: 'slides.e2e.ts',
  workers: 1,
  timeout: 60_000,
  outputDir: '../../../../../test-results/live-slides',
  use: { baseURL, colorScheme: 'dark', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: `${process.env.SHELF_BROWSER_PREBUILT === '1' ? '' : 'pnpm -w build && '}pnpm exec vite build --config src/live/editors/slides/testing/vite.config.mjs && node ../api/src/live/slides/testing/browser.mjs`,
    cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
    url: `${baseURL}/health`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
