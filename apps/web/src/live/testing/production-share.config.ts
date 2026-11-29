import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: 'production-share.check.ts',
  reporter: 'line',
  use: { browserName: 'chromium' },
});
