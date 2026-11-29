import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';

const origin = process.env.SHELF_SEALED_VIEWS_ORIGIN;
const headers = { authorization: `Bearer ${process.env.SHELF_TOKEN ?? ''}` };
const workspace = 'workspace-main';
const slot = {
  slotName: 'metrics',
  mode: 'replace',
  retainVersions: 1,
  schema: {
    type: 'object',
    required: ['label', 'total'],
    properties: { label: { type: 'string' }, total: { type: 'integer' } },
  },
};
const chart = {
  type: 'chart',
  attrs: {
    slot: 'metrics',
    spec: {
      mark: 'bar',
      encoding: {
        x: { field: 'label', type: 'nominal' },
        y: { field: 'total', type: 'quantitative' },
      },
    },
  },
};

async function requireSuccess(response: APIResponse) {
  expect(response.ok(), await response.text()).toBe(true);
}

async function createFixture(
  request: APIRequestContext,
  liveType: 'board' | 'sheet' | 'slides' | 'doc',
  title: string,
) {
  const created = await request.post('/api/v1/live/artifacts', {
    headers,
    data: {
      liveType,
      workspaceId: workspace,
      title,
      description: 'Sealed viewer fixture',
      ...(liveType === 'board' ? {} : { slots: [slot] }),
    },
  });
  await requireSuccess(created);
  const { artifactId } = (await created.json()) as { artifactId: string };
  const live = `/api/v1/live/artifacts/${artifactId}`;
  const editor = `/app/w/${workspace}/artifacts/${artifactId}/live`;
  return {
    editor,
    async edit(operations: object[]) {
      await requireSuccess(
        await request.post(`${live}/edits`, {
          headers,
          data: { liveType, idempotencyKey: randomUUID(), operations },
        }),
      );
    },
    async push(label: string, total: number) {
      await requireSuccess(
        await request.post(`${live}/slots/metrics/versions`, {
          headers,
          data: { idempotencyKey: randomUUID(), rows: [{ label, total }] },
        }),
      );
    },
    async expectFirstVersionEvicted() {
      expect((await request.get(`${live}/slots/metrics?version=1`, { headers })).status()).toBe(
        400,
      );
    },
    async checkpoint() {
      await requireSuccess(await request.post(`${live}/checkpoint`, { headers }));
      const current = await request.get(`/api/v1/artifacts/${artifactId}`, { headers });
      await requireSuccess(current);
      const { latestRevision } = (await current.json()) as {
        latestRevision: { revisionId: string };
      };
      return latestRevision.revisionId;
    },
    async share(data: object) {
      const response = await request.post(
        `/api/v1/workspaces/${workspace}/artifacts/${artifactId}/shares`,
        {
          headers: { ...headers, 'idempotency-key': randomUUID() },
          data,
        },
      );
      await requireSuccess(response);
      return ((await response.json()) as { url: string }).url;
    },
  };
}

async function signIn(page: Page) {
  await requireSuccess(
    await page.request.post('/api/auth/sign-in/email', {
      headers: { origin: origin as string },
      data: { email: 'owner@example.test', password: process.env.SHELF_TEST_OWNER_PASSWORD },
    }),
  );
}

function watchLiveRequests(page: Page) {
  const liveRequests: string[] = [];
  page.on('websocket', (socket) => liveRequests.push(socket.url()));
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.includes('/live/')) liveRequests.push(request.url());
  });
  return liveRequests;
}

function chartLabel(page: Page, label: string) {
  return page
    .locator(':is(.slides-canvas .shelf-slide:not([hidden]), .doc-content) .data-chart svg text')
    .filter({ hasText: label })
    .first();
}

test('pinned board renders crisp text and revision-scoped images', async ({
  page,
  browser,
  request,
}, info) => {
  const board = await createFixture(request, 'board', 'Pinned release board');
  await signIn(page);
  await page.goto(board.editor);
  const canvas = page.locator('.tl-canvas');
  await expect(canvas).toBeVisible();
  await expect(page.getByLabel('Connection and save status')).toHaveText('Connected');
  await canvas.click({ position: { x: 160, y: 160 } });
  await page.keyboard.press('t');
  await canvas.click({ position: { x: 160, y: 160 } });
  await page.keyboard.insertText('Release plan');
  await page.keyboard.press('Escape');
  await expect(canvas.getByText('Release plan', { exact: true })).toBeVisible();
  const upload = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/assets'),
  );
  await canvas.evaluate(async (element) => {
    const image = document.createElement('canvas');
    image.width = 160;
    image.height = 100;
    const context = image.getContext('2d');
    if (!context) throw new Error('No 2D canvas.');
    context.fillStyle = '#0f65e8';
    context.fillRect(0, 0, 160, 100);
    const blob = await new Promise<Blob | null>((done) => {
      image.toBlob(done, 'image/png');
    });
    if (!blob) throw new Error('No fixture image.');
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'plan.png', { type: 'image/png' }));
    const box = element.getBoundingClientRect();
    element.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: box.left + 420,
        clientY: box.top + 270,
      }),
    );
  });
  expect((await upload).status()).toBe(201);
  await expect(page.locator('img.tl-image[src^="/api/v1/live/"]:visible').first()).toBeVisible();
  await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
  const revisionId = await board.checkpoint();
  const link = await board.share({
    accessType: 'protected',
    target: { mode: 'pinned', revisionId },
  });
  const pinned = await browser.newPage();
  try {
    const liveRequests = watchLiveRequests(pinned);
    const asset = pinned.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith('/tree/content/preview') &&
        url.searchParams.get('revisionId') === revisionId &&
        url.searchParams.get('path')?.startsWith('assets/') === true
      );
    });
    await pinned.goto(link);
    expect((await asset).status()).toBe(200);
    const boardView = pinned.getByRole('region', { name: 'Sealed whiteboard' });
    const sealedCanvas = boardView.locator('.tl-canvas');
    await expect(sealedCanvas.getByText('Release plan', { exact: true })).toBeVisible();
    const image = sealedCanvas.locator('img.tl-image');
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
    await expect(pinned.getByText('Sealed revision', { exact: true })).toBeVisible();
    await expect(pinned.getByText('Read-only', { exact: true }).first()).toBeVisible();
    expect(liveRequests).toEqual([]);
    await pinned.screenshot({ path: info.outputPath('pinned-board.png') });
    await pinned.route('**/api/v1/public/config', (route) =>
      route.fulfill({ json: { boardsEnabled: false } }),
    );
    await pinned.reload();
    await expect(pinned.getByText('Whiteboards need a tldraw license key.')).toBeVisible();
    await expect(pinned.locator('.tl-canvas')).toHaveCount(0);
  } finally {
    await pinned.close();
  }
});

test('pinned sheet calculates formulas from sealed cells and slot values', async ({
  page,
  request,
}, info) => {
  const sheet = await createFixture(request, 'sheet', 'Pinned revenue sheet');
  await sheet.push('January', 23);
  await sheet.edit([
    { op: 'bindRange', slot: 'metrics', start: 'A1', end: 'A1', fields: ['total'] },
    { op: 'setCells', cells: [{ cell: 'B1', input: '=A1*3' }] },
  ]);
  const revisionId = await sheet.checkpoint();
  const link = await sheet.share({ accessType: 'public', target: { mode: 'pinned', revisionId } });
  await sheet.push('February', 71);
  await sheet.edit([{ op: 'setCells', cells: [{ cell: 'B1', input: '=A1*4' }] }]);
  const liveRequests = watchLiveRequests(page);
  await page.goto(link);
  const grid = page.getByRole('grid', { name: 'Sheet grid' });
  await expect(grid).toHaveAttribute('aria-readonly', 'true');
  await expect(grid.getByRole('gridcell', { name: 'A1, slot metrics' })).toHaveText('23');
  await expect(grid.getByRole('gridcell', { name: '69', exact: true })).toBeVisible();
  await expect(grid.getByText('71', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Formula bar' })).toHaveAttribute('readonly', '');
  expect(liveRequests).toEqual([]);
  await page.screenshot({ path: info.outputPath('pinned-sheet.png') });
});

test('Latest deck navigates to historical charts and their revision discussion', async ({
  page,
  request,
}, info) => {
  const deck = await createFixture(request, 'slides', 'Revenue presentation');
  await deck.push('January', 23);
  await deck.edit([
    {
      op: 'addSlide',
      slideId: 'revenue',
      afterSlideId: null,
      slide: { layout: 'chart', content: [chart] },
    },
  ]);
  const oldRevision = await deck.checkpoint();
  const link = await deck.share({
    accessType: 'public',
    target: { mode: 'latest' },
    revisionAccess: 'shared-history',
    commentPolicy: 'shared',
  });
  await deck.push('February', 71);
  await deck.edit([
    {
      op: 'addSlide',
      slideId: 'summary',
      afterSlideId: 'revenue',
      slide: { layout: 'title-and-body', content: '# February update' },
    },
  ]);
  const newRevision = await deck.checkpoint();
  expect(newRevision).not.toBe(oldRevision);
  await deck.expectFirstVersionEvicted();

  await page.goto(link);
  await expect(chartLabel(page, 'February')).toBeVisible();
  await page.getByRole('button', { name: 'Open artifact details' }).click();
  await page.getByRole('tab', { name: 'View & actions' }).click();
  const previous = page.getByRole('button', { name: 'View previous revision' });
  await previous.click();
  await expect(page).toHaveURL(new RegExp(`revision=${newRevision}`, 'u'));
  await expect(page.getByText('Sealed revision', { exact: true })).toBeVisible();
  await expect(chartLabel(page, 'February')).toBeVisible();
  const sealedRequests = watchLiveRequests(page);
  await previous.click();
  await expect(page).toHaveURL(new RegExp(`revision=${oldRevision}`, 'u'));
  await expect(chartLabel(page, 'January')).toBeVisible();
  await expect(chartLabel(page, 'February')).toHaveCount(0);
  expect(sealedRequests).toEqual([]);
  await expect(page.getByRole('complementary', { name: 'Discussion' })).toBeVisible();
  await expect(page.getByPlaceholder('Start a discussion…')).toBeVisible();
  await page.screenshot({ path: info.outputPath('historical-slide.png') });

  const revisions = page.getByRole('combobox', { name: 'Select revision' });
  await revisions.click();
  await page.getByRole('option', { name: 'Live', exact: true }).click();
  await expect(page).toHaveURL(new URL(link, origin).href);
  await expect(chartLabel(page, 'February')).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Discussion' })).toHaveCount(0);
});

test('document chart updates in Latest and survives eviction in a pin', async ({
  page,
  browser,
  request,
}, info) => {
  const doc = await createFixture(request, 'doc', 'Orders by region');
  await doc.push('North', 18);
  await signIn(page);
  await page.goto(doc.editor);
  const agent = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    await signIn(agent);
    await agent.route('**/api/v1/live/tickets', (route) =>
      route.continue({ headers: { ...route.request().headers(), ...headers } }),
    );
    await agent.goto(doc.editor);
    const collaborators = page.getByRole('list', { name: 'Present collaborators' });
    await expect(collaborators.getByText('Fixture', { exact: true })).toBeVisible();
    await expect(collaborators.getByText('Agent', { exact: true })).toBeVisible();
    await expect(collaborators).not.toContainText(/act_[A-Za-z0-9_-]{22}/u);
    await expect(agent.getByRole('list', { name: 'Present collaborators' })).toContainText('Owner');
    await page.screenshot({ path: info.outputPath('presence.png') });
  } finally {
    await agent.close();
  }
  await page.getByRole('button', { name: 'Insert chart' }).click();
  const dialog = page.getByRole('dialog', { name: 'Insert chart' });
  await dialog.getByLabel('Slot name').fill('metrics');
  await dialog.getByLabel('Category field').fill('label');
  await dialog.getByLabel('Value field').fill('total');
  await dialog.getByRole('button', { name: 'Insert chart' }).click();
  await expect(chartLabel(page, 'North')).toBeVisible();
  await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
  const revisionId = await doc.checkpoint();
  const latestLink = await doc.share({ accessType: 'public', target: { mode: 'latest' } });
  const pinnedLink = await doc.share({
    accessType: 'public',
    target: { mode: 'pinned', revisionId },
  });
  const latest = await browser.newPage();
  const pinned = await browser.newPage();
  try {
    await latest.goto(latestLink);
    await expect(chartLabel(latest, 'North')).toBeVisible();
    await doc.push('South', 36);
    await expect(chartLabel(latest, 'South')).toBeVisible({ timeout: 2_000 });
    await expect(chartLabel(page, 'South')).toBeVisible();
    await latest.screenshot({ path: info.outputPath('doc-chart-live.png') });
    await doc.expectFirstVersionEvicted();
    const liveRequests = watchLiveRequests(pinned);
    await pinned.goto(pinnedLink);
    await expect(chartLabel(pinned, 'North')).toBeVisible();
    await expect(chartLabel(pinned, 'South')).toHaveCount(0);
    await expect(pinned.getByRole('document', { name: 'Document' })).toHaveAttribute(
      'contenteditable',
      'false',
    );
    expect(liveRequests).toEqual([]);
    await pinned.screenshot({ path: info.outputPath('pinned-doc-chart.png') });
  } finally {
    await Promise.all([latest.close(), pinned.close()]);
  }
});
