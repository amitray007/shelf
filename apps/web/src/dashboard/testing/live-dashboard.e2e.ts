import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';

const listPath = '/app/w/workspace-main/artifacts';
const screenshots = 'test-results/live-dashboard';

async function signIn(page: Page) {
  await page.goto(listPath);
  await page.getByRole('textbox', { name: 'Email' }).fill('owner@example.test');
  await page.getByLabel('Password', { exact: true }).fill('dashboard-test-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new RegExp(`${listPath}$`, 'u'));
}

async function agentHeaders(page: Page, workspaceId: string, actorName: string) {
  const origin = new URL(page.url()).origin;
  const issue = await page.request.post('/api/v1/access-credentials', {
    headers: { origin },
    data: { actorName, grants: [{ workspaceId, action: 'live.edit' }] },
  });
  expect(issue.status()).toBe(201);
  const { token } = (await issue.json()) as { token: string };
  return { authorization: `Bearer ${token}`, origin };
}

test('offers only enabled optional types', async ({ page }) => {
  await page.route('**/api/v1/public/config', (route) =>
    route.fulfill({ json: { boardsEnabled: true, sheetsEnabled: true } }),
  );
  await signIn(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New live artifact' });
  await dialog.getByRole('combobox', { name: 'Type' }).press('Space');
  for (const name of ['Document', 'Slides', 'Dashboard', 'Whiteboard', 'Sheet']) {
    await expect(page.getByRole('option', { name, exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('creates, finds, restores, and shares a live document', async ({ page }, testInfo) => {
  const save = (name: string) =>
    page.screenshot({
      animations: 'disabled',
      path: join(screenshots, testInfo.project.name, `${name}.png`),
    });
  const title = `Project notes ${testInfo.project.name}`;
  await signIn(page);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New live artifact' });
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeFocused();
  await dialog.getByRole('combobox', { name: 'Type' }).click();
  await expect(page.getByRole('option', { name: 'Whiteboard' })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'Sheet', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Document', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Title' }).fill(title);
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Notes for the next release.');
  await save('create');
  await dialog.getByRole('button', { name: 'Create artifact' }).click();
  await expect(page).toHaveURL(/\/live$/u);
  const detailPath = new URL(page.url()).pathname.replace(/\/live$/u, '');
  const editor = page.getByRole('textbox', { name: 'Document', exact: true });
  await expect(editor).toBeEditable();
  await editor.pressSequentially('First saved group');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  const revisionPath = detailPath.replace(listPath, '/api/v1/artifacts');
  const waitForRevisions = (count: number) =>
    expect
      .poll(async () => {
        const response = await page.request.get(`${revisionPath}/revisions`);
        const history = (await response.json()) as { items: unknown[] };
        return history.items.length;
      })
      .toBe(count);
  await waitForRevisions(2);
  await editor.pressSequentially(' and second group');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await waitForRevisions(3);

  await page.getByRole('link', { name: 'Artifacts', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Search artifacts' });
  await search.fill(title);
  await expect(page).toHaveURL(/search=Project\+notes/u);
  const row = page.getByRole('row', { name: new RegExp(title, 'u') });
  await expect(row.getByText('Live · Document')).toBeVisible();
  await save('list');
  await row.getByRole('link', { name: title, exact: true }).click();

  const preview = page.getByRole('region', { name: 'Sealed revision preview' });
  await expect(preview.getByRole('document', { name: 'Document' })).toHaveText(
    'First saved group and second group',
  );
  await expect(preview.getByRole('toolbar')).toHaveCount(0);

  const lock = page.getByRole('switch', { name: 'Lock browser editing' });
  await expect(lock).not.toBeChecked();
  await lock.press('Space');
  await expect(lock).toBeChecked();
  await page.reload();
  await expect(lock).toBeChecked();
  await lock.click();
  await expect(lock).not.toBeChecked();

  await page.getByRole('tab', { name: 'History' }).click();
  const second = page.getByRole('listitem').filter({
    has: page.getByText('2nd', { exact: true }),
  });
  await expect(second.getByRole('list', { name: 'Contributors' })).toHaveText('Owner');
  const step = second.locator('details li');
  await expect(step).toBeHidden();
  const toggle = second.getByText('1 edit step', { exact: true });
  await toggle.press('Enter');
  await expect(step).toBeVisible();
  await expect(step.getByText('Owner', { exact: true })).toBeVisible();
  await expect(step.locator('time')).toHaveText(/^(?:now|\d+[a-z]+ ago)$/u);
  await expect(second).not.toContainText('act_');
  await save('detail-doc');
  const restore = second.getByRole('button', { name: 'Restore', exact: true });
  await restore.click();
  const confirmation = page.getByRole('dialog', { name: 'Restore 2nd revision' });
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toBeHidden();
  await waitForRevisions(3);
  await restore.click();
  await confirmation.getByRole('button', { name: 'Restore as latest' }).click();
  await expect(confirmation).toBeHidden();
  await expect(page.getByText('Restored from 2nd')).toBeVisible();
  await expect(preview.getByRole('document', { name: 'Document' })).toHaveText('First saved group');
  await page.getByRole('link', { name: 'Open live editor' }).click();
  await expect(editor).toHaveText('First saved group');
  await page.goto(detailPath);

  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const share = page.getByRole('dialog', { name: 'Share artifact' });
  const latest = share.getByRole('region', { name: 'public default link' });
  await expect(latest.getByText('Latest', { exact: true })).toBeVisible();
  await share.getByRole('button', { name: 'Create new link' }).click();
  await page.getByRole('button', { name: /^Options/u }).click();
  await page.getByRole('combobox', { name: 'Target' }).click();
  await page.getByRole('option', { name: 'Pinned revision' }).click();
  const pinnedResponse = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/shares'),
  );
  await page.getByRole('button', { name: 'Create protected link' }).click();
  expect((await pinnedResponse).status()).toBe(201);
  await expect(page.getByRole('dialog', { name: 'Share link created' })).toBeVisible();
});

test('previews sealed dashboard data and names the agent that edited it', async ({
  page,
}, testInfo) => {
  await signIn(page);
  const origin = new URL(page.url()).origin;
  const workspaceId = 'workspace-main';
  const headers = await agentHeaders(page, workspaceId, 'Revenue agent');
  const create = await page.request.post('/api/v1/live/artifacts', {
    headers: { origin },
    data: {
      workspaceId,
      liveType: 'data',
      title: 'Revenue dashboard',
      description: 'Sealed revenue at a glance.',
      slots: [
        {
          slotName: 'revenue',
          mode: 'replace',
          retainVersions: 1,
          schema: {
            type: 'object',
            required: ['value'],
            additionalProperties: false,
            properties: { value: { type: 'integer' } },
          },
        },
      ],
    },
  });
  expect(create.status(), await create.text()).toBe(201);
  const { artifactId } = (await create.json()) as { artifactId: string };
  const api = `/api/v1/live/artifacts/${artifactId}`;
  const push = (value: number) =>
    page.request.post(`${api}/slots/revenue/versions`, {
      headers,
      data: { idempotencyKey: `push-${value}`, rows: [{ value }] },
    });
  expect((await push(43)).ok()).toBe(true);
  const edit = await page.request.post(`${api}/edits`, {
    headers,
    data: {
      liveType: 'data',
      idempotencyKey: 'add-revenue-kpi',
      operations: [
        {
          op: 'upsertTile',
          tileId: 'revenue-kpi',
          tile: {
            type: 'kpi',
            title: 'Monthly revenue',
            slot: 'revenue',
            field: 'value',
            aggregate: 'latest',
          },
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  expect((await page.request.post(`${api}/checkpoint`, { headers })).ok()).toBe(true);
  expect((await push(99)).ok()).toBe(true);

  const sockets: string[] = [];
  page.on('websocket', (socket) => sockets.push(socket.url()));
  await page.goto(`${listPath}/${artifactId}`);
  const preview = page.getByRole('region', { name: 'Sealed revision preview' });
  await expect(preview.getByRole('heading', { name: 'Monthly revenue' })).toBeVisible();
  await expect(preview.locator('.data-kpi')).toHaveText('43');
  await expect(preview.getByRole('button', { name: 'Add tile' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open live editor' })).toBeVisible();
  expect(sockets).toEqual([]);
  await page.getByRole('tab', { name: 'History' }).click();
  const contributors = page.getByRole('list', { name: 'Contributors' });
  await expect(contributors.getByText('Revenue agent')).toBeVisible();
  await expect(contributors.getByLabel('Agent', { exact: true })).toBeVisible();
  await page.screenshot({
    animations: 'disabled',
    path: join(screenshots, testInfo.project.name, 'detail-data.png'),
  });
});

test('renders a sealed slide through the shared schema without deck controls', async ({ page }) => {
  await signIn(page);
  const origin = new URL(page.url()).origin;
  const workspaceId = 'workspace-main';
  const headers = await agentHeaders(page, workspaceId, 'Slides agent');
  const create = await page.request.post('/api/v1/live/artifacts', {
    headers: { origin },
    data: {
      workspaceId,
      liveType: 'slides',
      title: 'Release deck',
      description: 'Milestones for the next release.',
    },
  });
  expect(create.status(), await create.text()).toBe(201);
  const { artifactId } = (await create.json()) as { artifactId: string };
  const api = `/api/v1/live/artifacts/${artifactId}`;
  const edit = await page.request.post(`${api}/edits`, {
    headers,
    data: {
      liveType: 'slides',
      idempotencyKey: 'add-roadmap',
      operations: [
        {
          op: 'addSlide',
          slideId: 'roadmap',
          afterSlideId: null,
          slide: { layout: 'section', content: '# Roadmap\n\nQ1 milestones' },
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  expect((await page.request.post(`${api}/checkpoint`, { headers })).ok()).toBe(true);

  await page.goto(`${listPath}/${artifactId}`);
  const preview = page.getByRole('region', { name: 'Sealed revision preview' });
  await expect(preview.getByRole('heading', { name: 'Roadmap' })).toBeVisible();
  await expect(preview.getByText('Q1 milestones')).toBeVisible();
  await expect(preview.getByRole('button')).toHaveCount(0);
});

test('edits an existing credential from Access', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const actorName = `Outpost (${testInfo.project.name})`;
  const workspaceId = 'private';
  const issue = await page.request.post('/api/v1/access-credentials', {
    headers: { origin: new URL(page.url()).origin },
    data: {
      actorName,
      grants: [
        { workspaceId, action: 'file.publish' },
        { workspaceId, action: 'revision.read' },
        { workspaceId: 'scaleup', action: 'live.push' },
      ],
    },
  });
  expect(issue.status()).toBe(201);
  await page.goto('/app/w/private/access');
  const assertScopedPicker = async (dialog: ReturnType<Page['getByRole']>) => {
    await expect(dialog.getByText('private', { exact: true })).toBeVisible();
    await expect(dialog.getByText('scaleup', { exact: true })).toHaveCount(0);
    await expect(dialog.getByText('workspace-main', { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox')).toHaveCount(4);
    for (const name of [
      'Publish files',
      'Read revisions',
      'Edit live artifacts',
      'Push live data',
    ]) {
      await expect(dialog.getByRole('checkbox', { name })).toBeVisible();
    }
  };
  await page.getByRole('button', { name: 'Create Credential' }).click();
  const create = page.getByRole('dialog', { name: 'Create credential' });
  await assertScopedPicker(create);
  await create.getByRole('button', { name: 'Cancel' }).click();
  const row = page.getByRole('row').filter({ hasText: actorName });
  await expect(row.getByText('Publish files', { exact: true })).toBeVisible();
  await expect(row.getByText('Push live data', { exact: true })).toHaveCount(0);
  const actions = row.getByRole('button', { name: `Actions for ${actorName}` });
  await actions.press('Enter');
  await page.getByRole('menuitem', { name: 'Edit permissions' }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Edit permissions' });
  await assertScopedPicker(dialog);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  const live = dialog.getByRole('checkbox', { name: 'Edit live artifacts' });
  await live.press('Space');
  await expect(live).toBeChecked();
  const publish = dialog.getByRole('checkbox', { name: 'Publish files' });
  await publish.press('Space');
  await expect(publish).not.toBeChecked();
  const capture = async (stage: string) => {
    if (testInfo.project.name !== 'chromium') return;
    const path = (theme: string) => join(screenshots, 'credential-grants', `${stage}-${theme}.png`);
    await page.screenshot({ animations: 'disabled', path: path('dark') });
    // The app ships in dark mode. Capture a light palette preview for design review.
    const light = {
      'color-scheme': 'light',
      '--canvas': 'var(--canvas-light)',
      '--surface': 'var(--surface-light)',
      '--elevated': '#ffffff',
      '--line': '#dedee2',
      '--line-strong': 'var(--line-strong-light)',
      '--text': 'var(--text-light)',
      '--text-subtle': '#35353a',
      '--text-muted': '#595962',
      '--action-ink': 'var(--action-ink-light)',
      '--proof': '#23723a',
    };
    await page.evaluate((properties) => {
      document.documentElement.dataset.mode = 'light';
      for (const [key, value] of Object.entries(properties)) {
        document.documentElement.style.setProperty(key, value);
      }
    }, light);
    await page.screenshot({ animations: 'disabled', path: path('light') });
    await page.evaluate((keys) => {
      document.documentElement.dataset.mode = 'dark';
      for (const key of keys) document.documentElement.style.removeProperty(key);
    }, Object.keys(light));
  };
  await capture('dialog');
  await dialog.getByRole('button', { name: 'Review changes' }).press('Enter');
  const confirm = page.getByRole('dialog', { name: 'Confirm permission changes' });
  await expect(confirm.getByRole('button', { name: 'Back' })).toBeFocused();
  await expect(confirm.getByText('Added', { exact: true })).toBeVisible();
  await expect(confirm.getByText('Removed', { exact: true })).toBeVisible();
  await expect(confirm.getByText('Running agents will lose access')).toBeVisible();
  await capture('confirmation');
  await confirm.getByRole('button', { name: 'Save permissions' }).press('Enter');
  await expect(confirm).toBeHidden();
  await expect(page.getByRole('status')).toContainText(`Permissions saved for ${actorName}`);
  await expect(row.getByText('Edit live artifacts', { exact: true })).toBeVisible();
  await expect(row.getByText('Publish files', { exact: true })).toHaveCount(0);
  await expect(row.getByText(/Permissions changed/u)).toBeVisible();
  await expect(actions).toBeFocused();
  await capture('row');

  await page.goto('/app/w/scaleup/access');
  await expect(row.getByText('Push live data', { exact: true })).toBeVisible();
  await expect(row.getByText('Edit live artifacts', { exact: true })).toHaveCount(0);
});
