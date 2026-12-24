import { expect, test } from '@playwright/test';

import { markdownResolution, markdownShareId, shareSecret } from './fixtures.js';

test('an open Protected page renews its session before it expires', async ({ page }) => {
  await page.clock.install();
  let sessions = 0;
  await page.route(`**/api/v1/public/shares/${markdownShareId}/sessions`, (route) => {
    sessions += 1;
    return route.fulfill({
      json: {
        apiVersion: 'v1',
        shareId: markdownShareId,
        sessionId: route.request().postDataJSON().sessionId,
        token: `${'v'.repeat(24)}.${'t'.repeat(43)}`,
        issuedAt: '2026-08-19T00:00:00.000Z',
        expiresAt: '2026-08-20T00:00:00.000Z',
        resolution: markdownResolution,
      },
    });
  });
  await page.goto(`/s/${markdownShareId}#${shareSecret}`);
  await expect(page.locator('.viewer-main')).toBeVisible();
  await expect.poll(() => sessions).toBe(1);
  await page.clock.fastForward('23:00:01');
  await expect.poll(() => sessions).toBe(2);
});
