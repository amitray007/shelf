import { expect, test } from '@playwright/test';

import { markdownResolution } from './fixtures.js';

const publicCode = 'StaysOpen123';
const linkPath = `/api/v1/public/links/${publicCode}`;

test('failed update checks keep the open file on screen', async ({ page }) => {
  await page.clock.install();
  let offline = false;
  await page.route(`**${linkPath}/**`, (route) => {
    if (offline) return route.abort('internetdisconnected');
    if (new URL(route.request().url()).pathname.endsWith('/resolve'))
      return route.fulfill({
        json: {
          ...markdownResolution,
          accessType: 'public',
          publicCode,
          action: { type: 'content', path: `${linkPath}/content` },
        },
      });
    return route.fulfill({ contentType: 'text/markdown', body: 'Still here' });
  });
  await page.goto(`/s/${publicCode}`);
  const main = page.locator('.viewer-main');
  await expect(main).toContainText('Still here');

  offline = true;
  let failures = 0;
  page.on('requestfailed', () => (failures += 1));
  const returnToTab = () =>
    page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await returnToTab();
  // Run past the retry budget so the first check has given up before the next return.
  await page.clock.runFor(5_000);
  await expect.poll(() => failures).toBeGreaterThan(1);
  await page.clock.runFor(5_000);
  const settled = failures;
  await returnToTab();
  await expect.poll(() => failures).toBeGreaterThan(settled);
  // A reload, if one started, gives up and takes the page over within this window.
  await page.clock.runFor(10_000);
  await expect(main).toContainText('Still here');
  await expect(page.getByText('Opening artifact')).toHaveCount(0);
});
