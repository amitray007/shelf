import { type BrowserContext, expect, type Page, test } from '@playwright/test';

import { longArtifactName, workspaceId } from './fixtures.js';

const artifactsPath = `/app/w/${workspaceId}/artifacts`;

async function isolateFixtureState(context: BrowserContext, name: string): Promise<void> {
  await context.addCookies([
    { name: 'shelf-browser-state', value: name, domain: '127.0.0.1', path: '/' },
  ]);
}

async function deleteArtifact(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: `More actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Delete artifact' }).click();
  await page
    .getByRole('dialog', { name: 'Delete artifact?' })
    .getByRole('button', { name: 'Delete artifact' })
    .click();
}

test('an undone deletion returns only to the page that holds the artifact', async ({
  context,
  page,
}, testInfo) => {
  await isolateFixtureState(context, `undo-${testInfo.project.name}`);
  await page.route(`**/api/v1/workspaces/${workspaceId}/artifacts?*`, async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '1');
    await route.continue({ url: url.href });
  });
  await page.goto(artifactsPath);
  const rows = page.getByRole('table', { name: 'Artifacts' }).locator('tbody tr');
  await expect(rows).toHaveCount(1);
  const firstName = ((await rows.getByRole('link').first().textContent()) ?? '').trim();
  await deleteArtifact(page, firstName);
  await expect(page.getByRole('link', { name: firstName, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo deletion' }).click();
  await expect(page.getByRole('link', { name: firstName, exact: true })).toBeVisible();
  await expect(rows).toHaveCount(1);

  await page.getByRole('link', { name: /Next/u }).click();
  await expect(page).toHaveURL(/cursor=/u);
  await expect(page.getByRole('link', { name: firstName, exact: true })).toHaveCount(0);
  await expect(rows).toHaveCount(1);
});

test('the Trash recovery link includes the server address', async ({
  baseURL,
  context,
  page,
}, testInfo) => {
  await isolateFixtureState(context, `recovery-link-${testInfo.project.name}`);
  await page.goto(artifactsPath);
  await deleteArtifact(page, 'x');
  await expect(page.getByText('x deleted', { exact: true })).toBeVisible();
  await page.goto(`/app/w/${workspaceId}/trash`);
  await page.getByRole('button', { name: 'Recover', exact: true }).click();
  await expect(page.locator('.artifact-deletion-toast')).toContainText(`${baseURL}/s/shr_`);
});

test('an action after the session ends goes to sign-in and keeps the return path', async ({
  page,
}) => {
  const path = `${artifactsPath}?sort=created&order=desc`;
  await page.goto(path);
  await expect(page.getByRole('link', { name: longArtifactName, exact: true })).toBeVisible();
  await page.route('**/api/v1/**', (route) => route.fulfill({ status: 401, json: {} }));
  await deleteArtifact(page, longArtifactName);
  await expect(page).toHaveURL(`/signin?returnTo=${encodeURIComponent(path)}`);
});
