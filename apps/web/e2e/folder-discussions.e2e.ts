import { expect, test } from '@playwright/test';

import { commentThreads, folderResolution, folderTreePage } from './fixtures.js';

const publicCode = 'Discussion12';
const linkPath = `/api/v1/public/links/${publicCode}`;

test('older folder discussions load on request', async ({ page }) => {
  const [thread] = commentThreads;
  if (thread === undefined) throw new Error('The fixture has no thread');
  const cursors: unknown[] = [];
  await page.route(`**${linkPath}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/resolve'))
      return route.fulfill({
        json: {
          ...folderResolution,
          accessType: 'public',
          publicCode,
          commentPolicy: 'shared',
          action: { type: 'tree', path: `${linkPath}/tree` },
        },
      });
    if (pathname.endsWith('/comments/query')) {
      const { cursor } = route.request().postDataJSON() as { cursor?: string };
      cursors.push(cursor);
      return route.fulfill({
        json: { items: [thread], nextCursor: cursor === undefined ? 'older' : null },
      });
    }
    if (pathname.endsWith('/tree'))
      return route.fulfill({ json: { ...folderTreePage, nextCursor: null } });
    return route.fulfill({ contentType: 'text/plain', body: 'hello' });
  });
  await page.goto(`/s/${publicCode}`);
  await expect(page.getByText('hello')).toBeVisible();
  await page.getByRole('tab', { name: 'Show discussion' }).click();
  await page.getByRole('button', { name: 'Load older discussions' }).click();
  await expect.poll(() => cursors).toContain('older');
  await expect(page.getByRole('button', { name: 'Load older discussions' })).toHaveCount(0);
});
