import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: 'board.spec.ts',
  workers: 1,
  use: {
    baseURL: 'http://localhost:5757',
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.S2_CHROME || '/usr/bin/google-chrome' },
    viewport: { width: 1200, height: 800 },
  },
  webServer: {
    command: 'pnpm dev',
    url: 'http://localhost:5757',
    timeout: 30_000,
  },
});
