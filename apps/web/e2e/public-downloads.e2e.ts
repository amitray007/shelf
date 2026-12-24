import { expect, test } from '@playwright/test';

import { folderResolution, folderTreePage, markdownResolution } from './fixtures.js';

const publicCode = 'Download1234';
const linkPath = `/api/v1/public/links/${publicCode}`;
const folderPath = 'notes.txt';

for (const { name, resolution, downloadPath, expectedQuery } of [
  {
    name: 'folder file',
    resolution: {
      ...folderResolution,
      revisionAccess: 'shared-history',
      action: { type: 'tree', path: `${linkPath}/tree` },
    },
    downloadPath: `${linkPath}/tree/content`,
    expectedQuery: { path: folderPath, revisionId: folderResolution.revision.revisionId },
  },
  {
    name: 'shared-history file',
    resolution: {
      ...markdownResolution,
      action: { type: 'content', path: `${linkPath}/content` },
    },
    downloadPath: `${linkPath}/content`,
    expectedQuery: { revisionId: markdownResolution.revision.revisionId },
  },
]) {
  test(`a Public ${name} download names the file and revision on screen`, async ({ page }) => {
    await page.route(`**${linkPath}/**`, (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith('/resolve'))
        return route.fulfill({ json: { ...resolution, accessType: 'public', publicCode } });
      if (pathname.endsWith('/tree'))
        return route.fulfill({
          json: {
            ...folderTreePage,
            items: [
              {
                kind: 'file',
                path: folderPath,
                mediaType: 'text/plain',
                contentHash: `sha256:${'3'.repeat(64)}`,
                byteCount: 5,
              },
            ],
            nextCursor: null,
          },
        });
      return route.fulfill({
        contentType: 'text/plain',
        headers: route.request().isNavigationRequest()
          ? { 'content-disposition': 'attachment; filename="download.txt"' }
          : {},
        body: 'hello',
      });
    });
    await page.goto(`/s/${publicCode}`);
    await expect(page.locator('.viewer-main')).toContainText('hello');
    await page.getByRole('button', { name: 'Open artifact details' }).click();
    await page.getByRole('tab', { name: 'View & actions', exact: true }).click();
    const download = page
      .getByRole('dialog', { name: 'Artifact details' })
      .getByRole('button', { name: 'Download', exact: true });
    const requested = page.waitForRequest((request) => request.isNavigationRequest());
    await download.click();
    const url = new URL((await requested).url());
    expect(url.pathname).toBe(downloadPath);
    expect(Object.fromEntries(url.searchParams)).toEqual(expectedQuery);
  });
}
