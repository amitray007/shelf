import { expect, type Locator, type Page, test } from '@playwright/test';

import {
  artifactId,
  folderShareId,
  folderTreePage,
  htmlShareId,
  longArtifactName,
  markdownShareId,
  rendererOrigin,
  shareSecret,
  workspaceId,
} from './fixtures.js';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
test.skip(
  ({ browserName }) => browserName === 'firefox',
  'Playwright taps do not become clicks in Firefox.',
);

/** Pulls down from the top of a sheet with real touch input, so the browser may also scroll. */
async function drag(page: Page, sheet: Locator, distance: number): Promise<void> {
  const box = await sheet.boundingBox();
  if (box === null) throw new Error('The sheet is not visible.');
  const client = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  const touch = (type: 'touchStart' | 'touchMove', y: number) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x, y }] });
  await touch('touchStart', box.y + 12);
  for (let step = 1; step <= 10; step += 1) {
    await touch('touchMove', box.y + 12 + (distance * step) / 10);
    await page.waitForTimeout(16);
  }
  // Rest before release, so the distance decides and not the speed.
  await page.waitForTimeout(120);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('a menu sheet closes from a drag, an outside tap, Escape and its close button', async ({
  browserName,
  page,
}) => {
  await page.goto(`/app/w/${workspaceId}/artifacts`);
  const opener = page.getByRole('button', { name: `More actions for ${longArtifactName}` });
  const menu = page.getByRole('menu');
  const closings: (() => Promise<unknown>)[] = [
    () => page.touchscreen.tap(195, 40),
    () => page.keyboard.press('Escape'),
    () => page.getByRole('button', { name: 'Close', exact: true }).tap(),
  ];
  if (browserName === 'chromium') closings.push(() => drag(page, menu, 220));
  for (const close of closings) {
    await opener.tap();
    await expect(menu).toBeVisible();
    await close();
    await expect(menu).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

test('the discussion sheet takes typing, holds the page and closes by drag', async ({
  browserName,
  page,
}) => {
  await page.goto(`/s/${htmlShareId}#${shareSecret}`);
  const opener = page.getByRole('button', { name: 'Open discussion' });
  await opener.tap();
  const composer = page.getByRole('textbox', { name: 'Start a discussion…' });
  await expect(composer).toBeVisible();
  await expect(composer).not.toBeFocused();
  await composer.tap();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveCSS('font-size', '16px');
  expect(
    await page
      .locator('.artifact-surface')
      .evaluate((surface) => surface.closest('[inert]') !== null),
  ).toBe(true);

  if (browserName !== 'chromium') return;
  const sheet = page.locator("[data-testid='viewer-sidebar']");
  await drag(page, sheet, 40);
  await expect(composer).toBeVisible();
  await drag(page, sheet, 420);
  await expect(composer).toBeHidden();
  await expect(opener).toBeFocused();
});

test('a tap outside the details sheet closes it over an embedded page', async ({ page }) => {
  await page.goto(`/s/${htmlShareId}#${shareSecret}`);
  await expect(page.locator('iframe[title="idea.html isolated preview"]')).toBeVisible();
  await page.getByRole('button', { name: 'Open artifact details' }).tap();
  const details = page.getByRole('dialog', { name: 'Artifact details' });
  await expect(details).toBeVisible();
  await page.touchscreen.tap(195, 30);
  await expect(details).toBeHidden();
});

test('a scrolled file list scrolls back before its sheet moves', async ({ browserName, page }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium exposes real touch input to the test.');
  await page.route(`**/api/v1/public/shares/${folderShareId}/tree**`, async (route) => {
    if (!new URL(route.request().url()).pathname.endsWith('/tree')) {
      await route.fulfill({ contentType: 'text/plain', body: 'A short file.' });
      return;
    }
    const items = Array.from({ length: 60 }, (_, index) => ({
      path: `file-${String(index).padStart(2, '0')}.txt`,
      kind: 'file' as const,
      mediaType: 'text/plain',
      byteCount: 13,
      contentHash: `sha256:${'a'.repeat(64)}`,
    }));
    await route.fulfill({ json: { ...folderTreePage, items, nextCursor: null } });
  });
  await page.goto(`/s/${folderShareId}#${shareSecret}`);
  await page.getByRole('button', { name: 'Open files sidebar' }).tap();
  const list = page.locator('[data-file-tree-virtualized-scroll="true"]');
  await expect(list).toBeVisible();
  await list.evaluate((element) => element.scrollTo({ top: 900 }));
  await drag(page, list, 300);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThan(800);
  await expect(list).toBeInViewport();
});

test('phone navigation returns to the list where it was', async ({ page }) => {
  await page.goto(`/app/w/${workspaceId}/artifacts`);
  const sections = page.getByRole('navigation', { name: 'Dashboard sections' });
  await sections.getByRole('link', { name: 'Trash' }).tap();
  await expect(page.getByRole('heading', { level: 1, name: 'Trash' })).toBeVisible();
  await sections.getByRole('link', { name: 'Artifacts' }).tap();
  await page.getByRole('link', { name: longArtifactName, exact: true }).tap();
  await expect(page).toHaveURL(new RegExp(`${artifactId}$`, 'u'));
  // Another step inside the artifact must not become the target of Back.
  await page.getByRole('tab', { name: 'History' }).tap();
  await page.getByRole('button', { name: 'View', exact: true }).last().tap();
  await expect(page).toHaveURL(/revision=/u);
  await page.getByRole('link', { name: 'Back to artifacts' }).tap();
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/artifacts$`, 'u'));
  await expect(page.getByRole('link', { name: longArtifactName, exact: true })).toBeVisible();
});

/** The phone's back button. A WebView does the same: it steps back in the history. */
async function goBack(page: Page): Promise<void> {
  await page.evaluate(() => window.history.back());
}

function openSheets(page: Page): Promise<number> {
  return page.evaluate(() => window.history.state?.shelfSheets?.sheets ?? 0);
}

test('back closes the front sheet, then the one below, then leaves the page', async ({ page }) => {
  await page.goto('/__fixture/history-anchor');
  await page.goto(`/s/${markdownShareId}#${shareSecret}`);
  await page.getByRole('button', { name: 'Open artifact details' }).tap();
  const details = page.getByRole('dialog', { name: 'Artifact details' });
  await details.getByRole('tab', { name: 'View & actions', exact: true }).tap();
  await page.getByRole('combobox', { name: 'Select revision' }).tap();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect.poll(() => openSheets(page)).toBe(2);

  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await goBack(page);
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(details).toBeVisible();
  await expect.poll(() => openSheets(page)).toBe(1);
  await goBack(page);
  await expect(details).toBeHidden();
  await expect(page).toHaveURL(`/s/${markdownShareId}`);
  expect(requests).toEqual([]);
  await goBack(page);
  await expect(page).toHaveURL('/__fixture/history-anchor');
});

test('a sheet that closes another way leaves nothing in the history', async ({ page }) => {
  await page.goto(`/app/w/${workspaceId}/artifacts`);
  await page.getByRole('link', { name: longArtifactName, exact: true }).tap();
  await expect(page).toHaveURL(new RegExp(`${artifactId}$`, 'u'));
  const more = page.getByRole('button', { name: `More actions for ${longArtifactName}` });
  await more.tap();
  await page.getByRole('menuitem', { name: 'Rename artifact' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Rename artifact' });
  await expect(dialog).toBeVisible();
  await expect.poll(() => openSheets(page)).toBe(1);
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await expect.poll(() => openSheets(page)).toBe(0);
  await goBack(page);
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/artifacts$`, 'u'));
});

test('a reload with an open sheet comes back to the page alone', async ({ page }) => {
  await page.goto('/__fixture/history-anchor');
  await page.goto(`/s/${markdownShareId}#${shareSecret}`);
  await page.getByRole('button', { name: 'Open artifact details' }).tap();
  await expect.poll(() => openSheets(page)).toBe(1);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'One useful idea' })).toBeVisible();
  await expect.poll(() => openSheets(page)).toBe(0);
  await goBack(page);
  await expect(page).toHaveURL('/__fixture/history-anchor');
});

test('back closes a sheet before it steps back inside the embedded page', async ({ page }) => {
  // The fixture navigates itself away on purpose. This test needs a page that stays.
  await page.route(`${rendererOrigin}/render`, async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "location.href = 'https://navigation-canary.invalid/leak';",
      '',
    );
    await route.fulfill({ response, body });
  });
  await page.goto(`/s/${htmlShareId}#${shareSecret}`);
  await expect(page.locator('.renderer-stage[data-status="ready"]')).toBeVisible();
  const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
  if (frame === undefined) throw new Error('The embedded page is missing.');
  await expect(async () => {
    await frame.evaluate(() => {
      window.location.hash = 'section';
    });
    await page.waitForTimeout(300);
    expect(await frame.evaluate(() => window.location.hash)).toBe('#section');
  }).toPass();
  await page.getByRole('button', { name: 'Open discussion' }).tap();
  await expect.poll(() => openSheets(page)).toBe(1);
  await goBack(page);
  await expect(page.getByRole('textbox', { name: 'Start a discussion…' })).toBeHidden();
  expect(await frame.evaluate(() => window.location.hash)).toBe('#section');
});
