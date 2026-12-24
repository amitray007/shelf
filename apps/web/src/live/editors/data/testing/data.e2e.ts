import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test';
import axe from 'axe-core';

const exec = promisify(execFile);
const cwd = resolve(import.meta.dirname, '../../../../../../..');
const origin = process.env.SHELF_TEST_DATA_ORIGIN ?? 'http://127.0.0.1:43982';
const headers = { authorization: `Bearer ${process.env.SHELF_TOKEN ?? ''}` };
const reportDir = join(cwd, 'apps/web/test-results/live-data');

const revenue = {
  slotName: 'revenue',
  mode: 'replace',
  retainVersions: 1,
  schema: {
    type: 'object',
    required: ['label', 'value'],
    additionalProperties: false,
    properties: { label: { type: 'string' }, value: { type: 'integer' } },
  },
};

async function expectChartFits(page: Page) {
  const chart = page.locator('.data-chart');
  const svg = chart.locator('svg');
  await expect(svg).toBeVisible();
  await expect
    .poll(() =>
      svg.evaluate((plot) => {
        const stage = plot.parentElement;
        return (
          stage !== null &&
          Math.abs(stage.clientWidth - Number(plot.getAttribute('width'))) <= 1 &&
          Math.abs(stage.clientHeight - Number(plot.getAttribute('height'))) <= 1
        );
      }),
    )
    .toBe(true);
  await expect(svg.locator('text').first()).toHaveAttribute('font-family', /Geist Variable/u);
}

async function addKpi(page: Page, title: string, aggregate: 'latest' | 'count') {
  await page.getByRole('button', { name: 'Add tile' }).click();
  await page.getByLabel('Tile title').fill(title);
  await page.getByLabel('Tile type').selectOption('kpi');
  await page.getByLabel('Tile settings').fill(JSON.stringify({ field: 'value', aggregate }));
  await page.getByLabel('Slot name').fill('revenue');
  await expect(page.getByText(/Slot fields:/u)).toBeVisible();
  await page.getByRole('button', { name: 'Save tile' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
}

function revenueRows(label: string, value: unknown) {
  return [
    { label: 'October', value: 22 },
    { label: 'November', value: 35 },
    { label: 'December', value: 58 },
    { label, value },
  ];
}

test('marks a missed push stale without reloading and clears it on the next push', async ({
  page,
  request,
}) => {
  const created = await request.post('/api/v1/live/artifacts', {
    headers,
    data: {
      workspaceId: 'workspace-main',
      liveType: 'data',
      title: 'Slot freshness',
      description: 'A dashboard with a one-minute push schedule',
      slots: [{ ...revenue, staleAfter: 60 }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { artifactId } = await created.json();
  const live = `/api/v1/live/artifacts/${artifactId}`;
  const edit = await request.post(`${live}/edits`, {
    headers,
    data: {
      liveType: 'data',
      idempotencyKey: 'freshness-tile',
      operations: [
        {
          op: 'upsertTile',
          tileId: 'revenue',
          tile: {
            type: 'kpi',
            title: 'Latest revenue',
            slot: 'revenue',
            field: 'value',
            aggregate: 'latest',
          },
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  const share = await request.post(
    `/api/v1/workspaces/workspace-main/artifacts/${artifactId}/shares`,
    {
      headers: { ...headers, 'idempotency-key': `${artifactId}-freshness` },
      data: { accessType: 'public', target: { mode: 'latest' } },
    },
  );
  expect(share.ok(), await share.text()).toBe(true);
  const { publicCode } = await share.json();
  const push = async (value: number) => {
    const response = await request.post(`${live}/slots/revenue/versions`, {
      headers,
      data: { rows: [{ label: 'January', value }], idempotencyKey: `push-${value}` },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };

  await page.clock.install();
  const firstPushTime = new Date(Date.now() - 45_000).toISOString();
  await page.route(`**/shares/by-selector/${publicCode}/live/slots/revenue`, async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    // Keep the second push on real server time while advancing the browser clock.
    if (result.version === 1) result.updatedAt = firstPushTime;
    await route.fulfill({ response, json: result });
  });
  await page.goto(`/s/${publicCode}`);
  const tile = page.getByRole('region', { name: 'Latest revenue' });
  await expect(tile.getByText('No data yet')).toBeVisible();
  const navs: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navs.push(frame.url());
  });

  await push(43);
  const time = tile.locator('time');
  await expect(time).toHaveAttribute('datetime', firstPushTime);
  await expect(time).toHaveText(/^Updated /u);
  await tile.getByRole('button', { name: /^Updated /u }).focus();
  const absoluteTime = await page.evaluate(
    (iso) =>
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(
        new Date(iso),
      ),
    firstPushTime,
  );
  await expect(page.getByText(absoluteTime, { exact: true })).toBeVisible();
  await expect(tile.getByText('Stale', { exact: true })).toHaveCount(0);
  await page.clock.fastForward(16_000);
  await expect(tile.getByText('Stale', { exact: true })).toBeVisible();
  await expect(tile.locator('.data-kpi')).toHaveText('43');

  await push(72);
  await expect(tile.locator('.data-kpi')).toHaveText('72');
  await expect(tile.getByText('Stale', { exact: true })).toHaveCount(0);
  await expect(time).not.toHaveAttribute('datetime', firstPushTime);
  expect(navs).toEqual([]);
});

test('loads a busy dashboard, retries throttled reads, and restores its scroll', async ({
  page,
  request,
}) => {
  const slots = Array.from({ length: 10 }, (_, index) => ({
    ...revenue,
    slotName: `counts-${index}`,
  }));
  const created = await request.post('/api/v1/live/artifacts', {
    headers,
    data: {
      workspaceId: 'workspace-main',
      liveType: 'data',
      title: 'Dashboard with ten charts',
      description: 'The chart count exceeds the simultaneous download limit',
      slots,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { artifactId } = await created.json();
  const live = `/api/v1/live/artifacts/${artifactId}`;
  for (const { slotName } of slots) {
    const pushed = await request.post(`${live}/slots/${slotName}/versions`, {
      headers,
      data: { idempotencyKey: slotName, rows: [{ label: slotName, value: 5 }] },
    });
    expect(pushed.ok(), await pushed.text()).toBe(true);
  }
  const edited = await request.post(`${live}/edits`, {
    headers,
    data: {
      liveType: 'data',
      idempotencyKey: 'busy-dashboard',
      operations: slots.map(({ slotName }) => ({
        op: 'upsertTile',
        tileId: slotName,
        tile: {
          type: 'chart',
          title: `Chart ${slotName}`,
          slot: slotName,
          spec: {
            mark: 'bar',
            encoding: {
              x: { field: 'label', type: 'nominal' },
              y: { field: 'value', type: 'quantitative' },
            },
          },
        },
      })),
    },
  });
  expect(edited.ok(), await edited.text()).toBe(true);
  const share = await request.post(
    `/api/v1/workspaces/workspace-main/artifacts/${artifactId}/shares`,
    {
      headers: { ...headers, 'idempotency-key': `${artifactId}-busy-dashboard-share` },
      data: { accessType: 'public', target: { mode: 'latest' } },
    },
  );
  expect(share.ok(), await share.text()).toBe(true);
  const { publicCode } = await share.json();

  let active = 0;
  let peak = 0;
  let throttledAt: number | undefined;
  let retriedAfter: number | undefined;
  await page.route(`**/shares/by-selector/${publicCode}/live/slots/*`, async (route) => {
    peak = Math.max(peak, ++active);
    try {
      if (route.request().url().endsWith('/counts-0')) {
        if (throttledAt === undefined) {
          throttledAt = Date.now();
          await route.fulfill({ status: 429, headers: { 'Retry-After': '1' } });
          return;
        }
        retriedAfter = Date.now() - throttledAt;
      }
      await delay(150);
      await route.fulfill({ response: await route.fetch() });
    } finally {
      active--;
    }
  });
  await page.goto(`/s/${publicCode}`);
  await expect(page.locator('.data-chart svg')).toHaveCount(slots.length, { timeout: 15_000 });
  for (const { slotName } of slots) {
    await expect(page.locator('.data-chart svg text').filter({ hasText: slotName })).toHaveCount(1);
  }
  expect(retriedAfter).toBeGreaterThanOrEqual(1_000);
  expect(peak).toBeLessThanOrEqual(4);
  await page.unrouteAll({ behavior: 'wait' });

  const stage = page.getByRole('region', { name: 'Artifact content' });
  await stage.evaluate((element) => {
    element.scrollTop = 350;
  });
  await expect.poll(() => stage.evaluate((element) => element.scrollTop)).toBe(350);
  await expect
    .poll(() =>
      stage.evaluate(() =>
        Object.keys(localStorage).some((key) => key.includes(':data:share:public:')),
      ),
    )
    .toBe(true);
  await page.reload();
  await expect.poll(() => stage.evaluate((element) => element.scrollTop)).toBe(350);
});

test('push redraws Latest, sealed pin survives eviction, invalid push keeps the last good data', async ({
  browser,
  page,
  request,
}, testInfo) => {
  const temp = await mkdtemp(join(tmpdir(), 'shelf-u8-'));
  const rows = join(temp, 'rows.json');
  const operations = join(temp, 'operations.json');
  const create = await request.post('/api/v1/live/artifacts', {
    headers,
    data: {
      workspaceId: 'workspace-main',
      liveType: 'data',
      title: 'Revenue dashboard',
      description: 'Live browser test',
      slots: [revenue],
    },
  });
  expect(create.status(), await create.text()).toBe(201);
  const { artifactId } = (await create.json()) as { artifactId: string };
  const slot = `/api/v1/live/artifacts/${artifactId}/slots/revenue`;
  const browserErrors: string[] = [];
  const guest = await browser.newContext();
  const latest = await guest.newPage();
  const pinned = await guest.newPage();
  for (const tab of [page, latest, pinned]) {
    tab.on('pageerror', (error) => browserErrors.push(error.message));
    tab.on('console', (entry) => {
      if (/content security policy|unsafe-eval/iu.test(entry.text()))
        browserErrors.push(entry.text());
    });
  }
  async function push(label: string, value: unknown) {
    await writeFile(rows, JSON.stringify(revenueRows(label, value)));
    return exec(
      process.execPath,
      [
        'apps/cli/dist/index.js',
        'live',
        'push',
        '--artifact',
        artifactId,
        '--slot',
        'revenue',
        '--file',
        rows,
        '--idempotency-key',
        `${artifactId}-${label}`,
        '--url',
        origin,
        '--allow-insecure-loopback',
      ],
      { cwd },
    );
  }
  async function share(revisionId?: string) {
    const response = await request.post(
      `/api/v1/workspaces/workspace-main/artifacts/${artifactId}/shares`,
      {
        headers: { ...headers, 'idempotency-key': revisionId ?? `${artifactId}-latest` },
        data: {
          accessType: 'public',
          target: revisionId === undefined ? { mode: 'latest' } : { mode: 'pinned', revisionId },
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
    const result = (await response.json()) as {
      share?: { publicCode?: string };
      publicCode?: string;
    };
    return result.share?.publicCode ?? result.publicCode;
  }
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await push('January', 43);
    expect((await request.get(slot)).status()).toBe(401);
    const firstVersion = await (await request.get(`${slot}?version=1`, { headers })).json();
    expect(firstVersion).toMatchObject({
      version: 1,
      rows: revenueRows('January', 43),
    });
    const signedIn = await page.request.post('/api/auth/sign-in/email', {
      headers: { origin },
      data: { email: 'owner@example.test', password: 'data-browser-fixture-password' },
    });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    const ownerSockets: WebSocketRoute[] = [];
    await page.routeWebSocket('**/api/v1/live/connect', (socket) => {
      socket.connectToServer();
      ownerSockets.push(socket);
    });
    const owner = await page.goto(`/app/w/workspace-main/artifacts/${artifactId}/live`);
    expect(owner?.headers()['content-security-policy']).not.toContain('unsafe-eval');
    await expect(page.getByText('No tiles yet')).toBeVisible();
    await expect(page.getByText(/shelf live push/u)).toBeVisible();
    await exec(process.execPath, ['apps/cli/test/live-data-mcp-roundtrip.mjs', artifactId], {
      cwd,
    });
    await expect(page.getByRole('heading', { name: 'Revenue by month' })).toBeVisible();
    await expectChartFits(page);
    const originalHeight = (await page.locator('.data-chart').boundingBox())?.height ?? 0;
    const position = { x: 0, y: 0, w: 6, h: 5 };
    await writeFile(
      operations,
      JSON.stringify([{ op: 'setLayout', layout: { 'revenue-chart': position } }]),
    );
    const cli = (command: string, args: string[]) =>
      exec(
        process.execPath,
        ['apps/cli/dist/index.js', 'live', command, '--artifact', artifactId, ...args],
        { cwd },
      );
    const edited = await cli('edit', ['--type', 'data', '--ops', operations]);
    expect(JSON.parse(edited.stdout)).toMatchObject({ committedProgress: 1 });
    await expect
      .poll(async () => (await page.locator('.data-chart').boundingBox())?.height ?? originalHeight)
      .toBeLessThan(originalHeight);
    await expectChartFits(page);
    const read = await cli('read', ['--format', 'json']);
    expect(JSON.parse(read.stdout)).toMatchObject({
      content: { layout: { 'revenue-chart': position } },
    });
    await addKpi(page, 'Latest revenue', 'latest');
    await addKpi(page, 'Data points', 'count');
    const metric = (tab: Page) => tab.getByRole('region', { name: 'Latest revenue' });
    await expect(metric(page).locator('.data-kpi')).toHaveText('43');

    await page.getByRole('heading', { name: 'Data points' }).hover();
    await page.getByRole('button', { name: 'Edit Data points' }).click();
    const draftTitle = page.getByLabel('Tile title');
    await draftTitle.fill('Months counted');
    const reconnect = Promise.withResolvers<boolean>();
    await page.route('**/api/v1/live/tickets', async (route) => {
      await reconnect.promise;
      await route.continue();
    });
    const connection = page.getByRole('status', { name: 'Connection and save status' });
    await ownerSockets.at(-1)?.close({ code: 1012 });
    await expect(connection).toHaveText('Offline');
    await expect(metric(page).locator('.data-kpi')).toHaveText('43');
    await expect(page.getByRole('button', { name: 'Add tile' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Save tile' }).click();
    await expect(page.getByText('Reconnect to save this tile.')).toBeVisible();
    reconnect.resolve(true);
    await expect(connection).not.toHaveText('Offline');
    await expect(draftTitle).toHaveValue('Months counted');
    await page.getByRole('button', { name: 'Save tile' }).click();
    await expect(page.getByRole('heading', { name: 'Months counted' })).toBeVisible();

    const dashboard = JSON.parse((await cli('read', ['--format', 'json'])).stdout).content;
    expect(Object.values(dashboard.layout)).toEqual(
      expect.arrayContaining([position, { x: 6, y: 0, w: 3, h: 4 }, { x: 9, y: 0, w: 3, h: 4 }]),
    );
    const checkpoint = await request.post(`/api/v1/live/artifacts/${artifactId}/checkpoint`, {
      headers,
    });
    expect(checkpoint.ok(), await checkpoint.text()).toBe(true);
    const { revisionId } = (await checkpoint.json()) as { revisionId: string };
    expect(revisionId).toMatch(/^rev_/u);
    const latestCode = await share();
    const pinnedCode = await share(revisionId);
    expect(latestCode).toBeTruthy();
    expect(pinnedCode).toBeTruthy();
    const pinnedPath = `/api/v1/public/shares/by-selector/${pinnedCode}/live/slots/revenue`;
    const pinnedSockets: string[] = [];
    pinned.on('websocket', (socket) => pinnedSockets.push(socket.url()));
    await latest.goto(`${origin}/s/${latestCode}`);
    await pinned.goto(`${origin}/s/${pinnedCode}`);
    await expect(pinned.getByText('Sealed revision')).toBeVisible();
    const chartLabel = (tab: Page, label: string) =>
      tab.locator('.data-chart svg text').filter({ hasText: label });
    await expect(chartLabel(latest, 'January')).toBeVisible();
    await expectChartFits(latest);
    await expect(chartLabel(pinned, 'January')).toBeVisible();
    await expect(latest.getByRole('button', { name: 'Add tile' })).toHaveCount(0);
    const start = performance.now();
    await push('February', 72);
    await expect(chartLabel(latest, 'February')).toBeVisible({ timeout: 1800 });
    const redrawMs = Math.round(performance.now() - start);
    process.stdout.write(`${testInfo.project.name} CLI push to chart redraw: ${redrawMs} ms\n`);
    expect(redrawMs).toBeLessThan(2000);
    await expect(metric(latest).locator('.data-kpi')).toHaveText('72');
    await expect(metric(latest).getByText('+29 vs. previous update')).toBeVisible();
    expect((await request.get(`${slot}?version=1`, { headers })).ok()).toBe(false);
    expect(await (await request.get(pinnedPath)).json()).toMatchObject({
      version: 1,
      rows: revenueRows('January', 43),
    });
    await expect(chartLabel(pinned, 'January')).toBeVisible();
    await expect(metric(pinned).locator('.data-kpi')).toHaveText('43');
    await expect(metric(pinned).locator('time')).toHaveAttribute(
      'datetime',
      firstVersion.updatedAt,
    );
    await expect(metric(pinned).locator('time')).toHaveText(/^Data from /u);
    await expect(metric(pinned).getByText('Stale', { exact: true })).toHaveCount(0);
    await expect(push('March', 'wrong')).rejects.toMatchObject({
      code: 5,
      stderr: expect.stringContaining('INVALID_REQUEST'),
    });
    await expect(chartLabel(latest, 'February')).toBeVisible();
    expect(pinnedSockets).toEqual([]);
    await mkdir(reportDir, { recursive: true });
    await expectChartFits(page);
    const edit = page.getByRole('button', { name: 'Edit Revenue by month' });
    await page.mouse.move(0, 0);
    await expect(edit.locator('..')).toHaveCSS('opacity', '0');
    await page.getByRole('heading', { name: 'Revenue by month' }).hover();
    await expect(edit.locator('..')).toHaveCSS('opacity', '1');
    await page.mouse.move(0, 0);
    await edit.focus();
    await expect(edit.locator('..')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: join(reportDir, `${testInfo.project.name}-owner.png`) });
    await page.evaluate(axe.source);
    const { violations } = await page.evaluate(() => axe.run('.data-dashboard'));
    expect(
      violations.filter(({ impact }) => impact === 'critical' || impact === 'serious'),
    ).toEqual([]);
    const latestChart = latest.locator('.data-chart');
    const initialWidth = (await latestChart.boundingBox())?.width ?? 0;
    await latest.setViewportSize({ width: 1440, height: 900 });
    await expect
      .poll(async () => (await latestChart.boundingBox())?.width ?? 0)
      .toBeGreaterThan(initialWidth);
    await expectChartFits(latest);
    await latest.screenshot({ path: join(reportDir, `${testInfo.project.name}-latest.png`) });
    await latest.setViewportSize({ width: 768, height: 1024 });
    await expectChartFits(latest);
    await expect(latest.locator('.data-grid-stack')).toBeVisible();
    await pinned.screenshot({ path: join(reportDir, `${testInfo.project.name}-pinned.png`) });
    await pinned.route(
      (url) =>
        url.pathname.endsWith('/content/preview') &&
        url.searchParams.get('path') === 'content.json',
      async (route) => {
        const response = await route.fetch();
        const snapshot = await response.json();
        snapshot.tiles.broken = {
          type: 'table',
          title: 'Bad table',
          slot: 'revenue',
          columns: null,
        };
        snapshot.tiles.missing = null;
        await route.fulfill({ response, json: snapshot });
      },
    );
    await pinned.reload();
    await expect(pinned.getByRole('region', { name: 'Bad table' })).toContainText(
      'Select one or more declared slot columns.',
    );
    await expect(pinned.getByRole('region', { name: 'Invalid tile' })).toContainText(
      'Enter a title and a declared slot name.',
    );
    await expect(metric(pinned).locator('.data-kpi')).toHaveText('43');
    const phone = await browser.newContext({
      storageState: await page.context().storageState(),
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    try {
      const tab = await phone.newPage();
      await tab.goto(`${origin}/app/w/workspace-main/artifacts/${artifactId}/live`);
      await expectChartFits(tab);
      await expect(
        tab.getByRole('button', { name: 'Edit Revenue by month' }).locator('..'),
      ).toHaveCSS('opacity', '1');
      await tab.screenshot({ path: join(reportDir, `${testInfo.project.name}-phone.png`) });
      await tab.setViewportSize({ width: 320, height: 800 });
      await expectChartFits(tab);
      expect(
        await tab
          .locator('.data-dashboard')
          .evaluate(
            (dashboard) =>
              dashboard.clientWidth <= 320 && dashboard.scrollWidth === dashboard.clientWidth,
          ),
      ).toBe(true);
    } finally {
      await phone.close();
    }
    expect(browserErrors).toEqual([]);
  } finally {
    await guest.close();
    await rm(temp, { recursive: true, force: true });
  }
});
