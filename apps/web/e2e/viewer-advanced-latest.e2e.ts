import { expect, type Page, test } from '@playwright/test';

import {
  folderResolution,
  folderTreePage,
  htmlResolution,
  htmlShareId,
  rendererOrigin,
  shareSecret,
} from './fixtures.js';

const publicCode = 'Advanced1234';
const linkPath = `/api/v1/public/links/${publicCode}`;
const shownRevisionId = folderResolution.revision.revisionId;
const newerRevision = {
  revisionId: `rev_${'z'.repeat(22)}`,
  revisionNumber: folderResolution.revision.revisionNumber + 1,
  createdAt: folderResolution.revision.createdAt,
};
const { navigation: _navigation, ...folderShare } = folderResolution;
const shown = {
  ...folderShare,
  revisionAccess: 'target-only',
  accessType: 'public',
  publicCode,
  action: { type: 'tree', path: `${linkPath}/tree` },
};
const newer = {
  ...shown,
  revision: { ...shown.revision, ...newerRevision },
  latestRevision: newerRevision,
};
const files = [
  ['notes.txt', 'text/plain'],
  ['later.txt', 'text/plain'],
  ['tone.wav', 'audio/wav'],
] as const;

/** A target-only Latest folder link whose server refuses the shown revision once it advances. */
async function openLink(page: Page) {
  const link = { published: false, downloads: [] as string[] };
  await page.route(`**${linkPath}/**`, (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith('/resolve'))
      return route.fulfill({ json: link.published ? newer : shown });
    if (request.isNavigationRequest()) {
      link.downloads.push(request.url());
      return route.fulfill({
        headers: { 'content-disposition': 'attachment; filename="notes.txt"' },
        body: 'hello',
      });
    }
    const current = link.published ? newerRevision.revisionId : shownRevisionId;
    if ((searchParams.get('revisionId') ?? current) !== current)
      return route.fulfill({
        status: 404,
        json: { error: { code: 'SHARE_NOT_FOUND', message: 'Not found.', retryable: false } },
      });
    if (pathname.endsWith('/tree'))
      return route.fulfill({
        json: {
          ...folderTreePage,
          revisionId: current,
          items: files.map(([path, mediaType]) => ({
            kind: 'file',
            path,
            mediaType,
            contentHash: `sha256:${'3'.repeat(64)}`,
            byteCount: 5,
          })),
        },
      });
    return route.fulfill({ contentType: 'text/plain', body: 'hello' });
  });
  await page.goto(`/s/${publicCode}`);
  await expect(page.locator('.viewer-main')).toContainText('hello');
  return link;
}

async function clickDownload(page: Page) {
  await page.getByRole('button', { name: 'Open artifact details' }).click();
  await page.getByRole('tab', { name: 'View & actions', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Artifact details' })
    .getByRole('button', { name: 'Download', exact: true })
    .click();
}

const notification = (page: Page) => page.locator('.viewer-update-notification');

for (const [kind, path] of [
  ['text', 'later.txt'],
  ['media', 'tone.wav'],
] as const) {
  test(`opening a ${kind} file of a replaced revision offers the newer version`, async ({
    page,
  }) => {
    const link = await openLink(page);
    link.published = true;
    await expect(notification(page)).toHaveCount(0);
    await page.getByRole('treeitem', { name: path }).click();
    await expect(notification(page)).toContainText('A newer version is available');
  });
}

test('a download from a target-only link names the shown revision', async ({ page }) => {
  const link = await openLink(page);
  await clickDownload(page);
  await expect.poll(() => link.downloads).toHaveLength(1);
  expect(new URL(link.downloads[0] ?? '').searchParams.get('revisionId')).toBe(shownRevisionId);
});

test('a download of a replaced revision offers the newer version instead', async ({ page }) => {
  const link = await openLink(page);
  link.published = true;
  await clickDownload(page);
  await expect(notification(page)).toContainText('A newer version is available');
  expect(link.downloads).toEqual([]);
});

test('a download that cannot start says so', async ({ page }) => {
  const link = await openLink(page);
  await page.route(`**${linkPath}/resolve`, (route) => route.abort('failed'));
  await clickDownload(page);
  await expect(notification(page)).toContainText('The download could not start.');
  expect(link.downloads).toEqual([]);
});

test('an HTML preview that stays unavailable offers the newer version', async ({ page }) => {
  await page.route(`${rendererOrigin}/render`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.route(`**/shares/${htmlShareId}/resolve`, (route) =>
    route.fulfill({
      json: {
        ...htmlResolution,
        revision: { ...htmlResolution.revision, ...newerRevision },
        latestRevision: newerRevision,
      },
    }),
  );
  await page.goto(`/s/${htmlShareId}#${shareSecret}`);
  await expect(notification(page)).toContainText('A newer version is available');
});
