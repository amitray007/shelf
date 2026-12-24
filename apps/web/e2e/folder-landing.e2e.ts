import { expect, test } from '@playwright/test';

import { folderResolution, folderTreePage } from './fixtures.js';

const publicCode = 'LandingFile1';
const linkPath = `/api/v1/public/links/${publicCode}`;

test('a folder waits for its index file instead of opening the first file listed', async ({
  page,
}) => {
  const file = (path: string) => ({
    path,
    kind: 'file',
    mediaType: 'text/plain',
    contentHash: `sha256:${'a'.repeat(64)}`,
    byteCount: 10,
  });
  const secondPage = Promise.withResolvers<undefined>();
  const opened: (string | null)[] = [];
  await page.route(`**${linkPath}/**`, async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.endsWith('/resolve'))
      return route.fulfill({
        json: {
          ...folderResolution,
          accessType: 'public',
          publicCode,
          action: { type: 'tree', path: `${linkPath}/tree` },
        },
      });
    if (!pathname.endsWith('/tree')) {
      opened.push(searchParams.get('path'));
      return route.fulfill({ contentType: 'text/plain', body: 'file body' });
    }
    if (!searchParams.has('cursor'))
      return route.fulfill({
        json: { ...folderTreePage, items: [file('a.txt'), file('b.txt')], nextCursor: 'next' },
      });
    await secondPage.promise;
    return route.fulfill({
      json: { ...folderTreePage, items: [file('index.htm'), file('z.txt')], nextCursor: null },
    });
  });
  await page.goto(`/s/${publicCode}`);
  await expect(page.getByRole('heading', { name: 'Files' })).toBeVisible();
  secondPage.resolve(undefined);
  await expect.poll(() => opened).toContain('index.htm');
  expect(opened).not.toContain('a.txt');
});
