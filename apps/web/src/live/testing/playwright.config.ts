import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const baseURL = 'http://127.0.0.1:43876';

export default defineConfig({
  testMatch: '**/*.e2e.ts',
  outputDir: '../../../test-results/live-shell',
  use: { baseURL, colorScheme: 'dark', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: `${process.env.SHELF_BROWSER_PREBUILT === '1' ? '' : 'pnpm build && '}pnpm exec vite build --config src/live/testing/vite.config.mjs && pnpm exec vite preview --port 43876 --strictPort`,
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
