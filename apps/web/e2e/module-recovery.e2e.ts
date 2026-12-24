import { expect, type Page, test } from '@playwright/test';

import { markdownShareId, shareSecret } from './fixtures.js';

const cookieName = 'shelf-browser-fail-chunk';
const link = `/s/${markdownShareId}#${shareSecret}`;

async function breakChunk(page: Page, value: string) {
  await page.context().addCookies([{ name: cookieName, value, url: 'http://127.0.0.1:43873' }]);
}

test.beforeEach(async ({ page }) => {
  // Headless WebKit on Linux reports that it is offline.
  await page.addInitScript(() =>
    Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true }),
  );
});

for (const chunk of ['viewer-page', 'markdown-view']) {
  test(`opens the page after the ${chunk} download fails once`, async ({ page }, testInfo) => {
    await breakChunk(page, `${chunk}.once.${testInfo.testId}-${testInfo.retry}`);
    let failures = 0;
    page.on('response', (response) => {
      if (response.status() === 503) failures += 1;
    });
    await page.goto(link);
    await expect(page.locator('.viewer-main')).toContainText('One useful idea');
    expect(failures).toBe(1);
  });
}

test('offers Reload when the download keeps failing', async ({ page }) => {
  await breakChunk(page, 'viewer-page.always');
  let loads = 0;
  page.on('load', () => (loads += 1));
  await page.goto(link);
  // The automatic reload comes first. The button that stays belongs to the second load.
  await expect.poll(() => loads).toBe(2);
  const reload = page.getByRole('button', { name: 'Reload' });
  await expect(reload).toBeVisible();
  await page.context().clearCookies({ name: cookieName });
  await reload.click();
  await expect(page.locator('.viewer-main')).toContainText('One useful idea');
});
