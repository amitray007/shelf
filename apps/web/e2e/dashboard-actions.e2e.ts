import { type BrowserContext, expect, type Page, test } from '@playwright/test';

import { workspaceId } from './fixtures.js';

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
