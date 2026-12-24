import { expect, type Page, test } from '@playwright/test';

import { folderShareId, shareSecret, xlsxShareId, yamlShareId } from './fixtures.js';

async function allowSharedComments(page: Page, shareId: string): Promise<void> {
  await page.route(`**/api/v1/public/shares/${shareId}/sessions`, async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.resolution.commentPolicy = 'shared';
    await route.fulfill({ response, json: payload });
  });
  await page.route(`**/api/v1/public/shares/${shareId}/resolve`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), commentPolicy: 'shared' },
    });
  });
}

test('a folder comment draft stays with the file it was written on', async ({ page }) => {
  await allowSharedComments(page, folderShareId);
  await page.goto(`/s/${folderShareId}#${shareSecret}`);
  await expect(page.getByRole('region', { name: 'Folder browser' })).toBeVisible();
  const draft = page.getByRole('textbox', { name: 'Start a discussion…' });
  const context = page.locator('.review-composer-context');
  const openFile = async (name: string) => {
    await page.getByRole('tab', { name: 'Show file tree' }).click();
    await page.getByRole('treeitem', { name }).click();
    await page.getByRole('tab', { name: 'Show discussion', exact: true }).click();
    await expect(context).toContainText(name);
  };
  await openFile('README.md');
  await draft.fill('About the README.');
  await openFile('checksums.txt');
  await expect(draft).toHaveValue('');
  await draft.fill('About the checksums.');
  await openFile('README.md');
  await expect(draft).toHaveValue('About the README.');
  await openFile('checksums.txt');
  await expect(draft).toHaveValue('About the checksums.');
});

test('arrow, Home, and End keys move the caret inside a line comment', async ({ page }) => {
  await allowSharedComments(page, yamlShareId);
  await page.goto(`/s/${yamlShareId}#${shareSecret}`);
  await page.getByRole('button', { name: 'Open artifact details' }).click();
  const panel = page.getByRole('dialog', { name: 'Artifact details' });
  await panel.getByRole('tab', { name: 'View & actions' }).click();
  await panel.getByRole('tab', { name: 'Source' }).click();
  const source = page.locator('.source-view-content');
  await source.locator('diffs-container').press('ArrowDown');
  await expect(source.getByText('Comment on line 2', { exact: true })).toBeVisible();

  const draft = source.getByRole('textbox', { name: 'Leave a comment…' });
  await draft.fill('First line\nSecond line');
  for (const key of ['ArrowUp', 'ArrowDown', 'End', 'Home']) {
    await draft.press(key);
    await expect(source.getByText('Comment on line 2', { exact: true })).toBeVisible();
    await expect(draft).toHaveValue('First line\nSecond line');
  }
  expect(await draft.evaluate((element) => (element as HTMLTextAreaElement).selectionStart)).toBe(
    'First line\n'.length,
  );
});

test('opening the discussion keeps the parsed workbook', async ({ page }) => {
  await allowSharedComments(page, xlsxShareId);
  await page.goto(`/s/${xlsxShareId}#${shareSecret}`);
  const grid = page.getByRole('grid');
  await expect(grid).toBeVisible();
  const loadedGrid = await grid.elementHandle();
  await page.getByRole('button', { name: 'Open discussion' }).click();
  await page.getByRole('textbox', { name: 'Start a discussion…' }).fill('About the workbook.');
  await expect(grid).toBeVisible();
  expect(await loadedGrid?.evaluate((element) => element.isConnected)).toBe(true);
});
