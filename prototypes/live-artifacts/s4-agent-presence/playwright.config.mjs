import { defineConfig } from '@playwright/test'

export default defineConfig({
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:4174',
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' },
  },
  webServer: [
    { command: 'pnpm run server', url: 'http://127.0.0.1:12384/spike/health' },
    { command: 'pnpm dev', url: 'http://127.0.0.1:4174' },
  ],
})
