import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type WebSocketRoute,
} from '@playwright/test';

const artifact = 'art_0000000000000000000000';
const path = `/app/w/workspace/artifacts/${artifact}/live/sheet`;
const live = `/api/v1/live/artifacts/${artifact}`;
const agent = { 'x-fixture-actor': 'Release bot' };
const cli = fileURLToPath(new URL('../../../../../../cli/dist/index.js', import.meta.url));

async function shelf(args: string[]) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'live', ...args, '--url', 'http://127.0.0.1:43891', '--allow-insecure-loopback'],
    { env: { ...process.env, SHELF_TOKEN: 'sheet-test-token' } },
  );
  return JSON.parse(stdout) as { artifactId: string };
}

async function edit(request: APIRequestContext, operations: object[]) {
  return request.post(`${live}/edits`, {
    headers: agent,
    data: {
      liveType: 'sheet',
      idempotencyKey: randomUUID(),
      operations,
      status: 'Updating the sheet',
    },
  });
}

async function enter(page: Page, row: number, column: number, input: string) {
  await page
    .getByRole('row')
    .nth(row)
    .getByRole('gridcell')
    .nth(column - 1)
    .click();
  const formula = page.getByRole('textbox', { name: 'Formula bar' });
  await formula.fill(input);
  await formula.press('Enter');
}

test('sheets recalculate across peers, show agent presence and project slot pushes', async ({
  browser,
  request,
}, info) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  const left = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Mira' } });
  const right = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Avery' } });
  const visitor = await browser.newPage();
  const errors: Error[] = [];
  for (const page of [left, right, visitor]) page.on('pageerror', (error) => errors.push(error));
  try {
    await Promise.all([
      left.goto(path),
      right.goto(path),
      visitor.goto('/test/share/SHEETVISIT01'),
    ]);
    await expect(left.getByRole('grid')).toHaveAttribute('aria-readonly', 'false');
    await expect(right.getByRole('grid')).toHaveAttribute('aria-readonly', 'false');
    await expect(visitor.getByRole('grid')).toHaveAttribute('aria-readonly', 'true');
    await enter(left, 1, 1, '7');
    await enter(right, 1, 2, '=A1*3');
    await expect(left.getByRole('gridcell', { name: '21', exact: true })).toBeVisible();
    await expect(visitor.getByRole('gridcell', { name: '21', exact: true })).toBeVisible();
    await enter(left, 1, 1, '8');
    await expect(right.getByRole('gridcell', { name: '24', exact: true })).toBeVisible();
    await expect(visitor.getByRole('gridcell', { name: '24', exact: true })).toBeVisible();

    await right.getByRole('row').nth(2).getByRole('gridcell').nth(1).click();
    await expect(visitor.locator('.sheet-cursor').filter({ hasText: 'Mira' })).toBeVisible();
    await expect(visitor.locator('.sheet-cursor').filter({ hasText: 'Avery' })).toBeVisible();
    const edits = edit(request, [
      {
        op: 'setCells',
        cells: Array.from({ length: 200 }, (_, index) => ({
          cell: `${String.fromCodePoint(67 + (index % 10))}${1 + Math.floor(index / 10)}`,
          input: String(1000 + index),
        })),
      },
    ]);
    await expect(
      visitor.locator('.sheet-cursor').filter({ hasText: 'Updating the sheet' }).first(),
    ).toBeVisible();
    await visitor.screenshot({ path: info.outputPath('sheet-two-humans-and-agent.png') });
    const edited = await edits;
    expect(edited.ok(), await edited.text()).toBe(true);
    expect(await edited.json()).toMatchObject({ committedProgress: 1 });
    const snapshot = await request.get(`${live}/content`, { headers: agent });
    expect((await snapshot.json()).content.cells).toHaveLength(202);

    const slot = await request.put(`${live}/slots/metrics`, {
      headers: agent,
      data: {
        schema: { type: 'object', properties: { total: { type: 'number' } } },
        mode: 'replace',
      },
    });
    expect(slot.ok(), await slot.text()).toBe(true);
    const binding = await edit(request, [
      { op: 'bindRange', slot: 'metrics', start: 'B2', end: 'B3', fields: ['total'] },
    ]);
    expect(binding.ok(), await binding.text()).toBe(true);
    const data = info.outputPath('metrics.json');
    await writeFile(data, '[{"total":91}]');
    await shelf(['push', '--artifact', artifact, '--slot', 'metrics', '--file', data]);
    for (const page of [left, right, visitor]) {
      const bound = page.getByRole('gridcell', { name: 'B2, slot metrics' });
      await expect(bound.locator('.sheet-value')).toHaveText('91', { timeout: 12_000 });
      await expect(bound).toHaveAttribute('data-readonly', 'true');
    }

    let throttledAt: number | undefined;
    let retriedAfter: number | undefined;
    await left.route(`**${live}/sheet-bindings`, async (route) => {
      if (throttledAt === undefined) {
        throttledAt = performance.now();
        await route.fulfill({ status: 429, headers: { 'Retry-After': '1' } });
        return;
      }
      retriedAfter ??= performance.now() - throttledAt;
      await route.continue();
    });
    await writeFile(data, '[{"total":137}]');
    await shelf(['push', '--artifact', artifact, '--slot', 'metrics', '--file', data]);
    const refreshed = left.getByRole('gridcell', { name: 'B2, slot metrics' });
    await expect(refreshed.locator('.sheet-value')).toHaveText('137');
    expect(retriedAfter).toBeGreaterThanOrEqual(1_000);

    const deletion = await edit(request, [{ op: 'deleteRows', before: 'A1', count: 1 }]);
    expect(await deletion.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST', message: 'Deleting rows and columns is disabled.' },
    });
    await visitor.screenshot({ path: info.outputPath('sheet-visitor.png') });
    const projectionError = 'The sheet projection exceeds 32 MiB.';
    await visitor.route('**/sheet-bindings', (route) =>
      route.fulfill({
        status: 413,
        json: { error: { code: 'LIVE_STATE_TOO_LARGE', message: projectionError } },
      }),
    );
    await visitor.reload();
    await expect(visitor.getByRole('alert').filter({ hasText: projectionError })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([left.close(), right.close(), visitor.close()]);
  }
});

test('Delete clears every cell in the selected rectangle', async ({ page, request }) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(path);
  const grid = page.getByRole('grid');
  await expect(grid).toHaveAttribute('aria-readonly', 'false');
  for (const [row, column, value] of [
    [1, 1, '1'],
    [1, 2, '2'],
    [2, 1, '3'],
    [2, 2, '4'],
    [2, 3, '5'],
  ] as const)
    await enter(page, row, column, value);
  const cell = (row: number, column: number) =>
    grid
      .getByRole('row')
      .nth(row)
      .getByRole('gridcell')
      .nth(column - 1);
  await cell(1, 1).click();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Delete');
  for (const [row, column] of [
    [1, 1],
    [1, 2],
    [2, 1],
    [2, 2],
  ] as const)
    await expect(cell(row, column).locator('.sheet-value')).toHaveText('');
  await expect(cell(2, 3).locator('.sheet-value')).toHaveText('5');
});

async function paste(page: Page, text: string) {
  await page.getByRole('grid').evaluate((element, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, text);
}

test('paste starts at the top left, keeps line breaks, grows the sheet or changes nothing', async ({
  page,
  request,
}) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(path);
  const grid = page.getByRole('grid');
  await expect(grid).toHaveAttribute('aria-readonly', 'false');
  const cell = (row: number, column: number) =>
    grid.locator(`[aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${column + 1}"]`);
  await cell(2, 2).click();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  const rows = Array.from({ length: 499 }, (_, index) => `row ${index}\t${index}`);
  await paste(page, ['"two\nlines"\t+1 (555) 123-4567', ...rows].join('\r\n'));
  await expect(cell(2, 2)).toHaveText('two\nlines');
  await expect(cell(2, 3)).toHaveText('+1 (555) 123-4567');
  await expect(cell(3, 2)).toHaveText('row 0');
  await expect(grid).toHaveAttribute('aria-rowcount', '502');
  await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
  const saved = async () =>
    (await (await request.get(`${live}/content`, { headers: agent })).json()).content;
  const content = await saved();
  expect(content.rows).toHaveLength(501);
  expect(content.cells).toHaveLength(1000);
  expect(content.cells.at(-1)).toMatchObject({ row: 501, column: 3, input: '498' });

  await paste(page, Array.from({ length: 20_001 }, () => '1').join('\n'));
  await expect(page.getByRole('alert')).toHaveText(
    'A sheet can contain at most 20,000 populated cells.',
  );
  await expect(grid).toHaveAttribute('aria-rowcount', '502');

  await paste(page, Array.from({ length: 600 }, () => 'x'.repeat(2000)).join('\n'));
  await expect(page.getByRole('alert').filter({ hasText: 'Edit not saved' })).toContainText(
    'The edit exceeds 1 MiB. Paste a smaller section.',
  );
  await expect(grid).toHaveAttribute('aria-rowcount', '502');
  await expect(grid).toHaveAttribute('aria-readonly', 'false');
  expect(await saved()).toEqual(content);
});

test('row insertion keeps formula references and column width supports pointer and keyboard', async ({
  page,
  request,
}, info) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(path);
  await expect(page.getByRole('grid')).toHaveAttribute('aria-readonly', 'false');
  await enter(page, 1, 1, '7');
  await enter(page, 1, 2, '=$A$1*3');
  const inserted = await edit(request, [{ op: 'insertRows', before: 'A1', count: 1 }]);
  expect(inserted.ok(), await inserted.text()).toBe(true);
  const moved = page.getByRole('row').nth(2).getByRole('gridcell').nth(1);
  await expect(moved).toHaveText('21');
  await moved.click();
  await expect(page.getByRole('textbox', { name: 'Formula bar' })).toHaveValue('=$A$2*3');
  await page.screenshot({ path: info.outputPath('sheet-formula-after-insert.png') });

  const xlsx = info.outputPath('sheet-after-insert.xlsx');
  await shelf(['export', '--artifact', artifact, '--format', 'xlsx', '--output', xlsx]);
  const imported = await shelf([
    'create',
    '--workspace',
    'workspace',
    '--type',
    'sheet',
    '--title',
    'Moved formula',
    '--description',
    'XLSX export after row insert',
    '--from',
    xlsx,
  ]);
  const exported = await request.get(`/api/v1/live/artifacts/${imported.artifactId}/content`, {
    headers: agent,
  });
  expect((await exported.json()).content.cells).toContainEqual({
    row: 2,
    column: 2,
    input: '=$A$2*3',
    value: '21',
  });

  const header = page.getByRole('columnheader').first();
  const handle = await header.locator('.sheet-resize').boundingBox();
  if (!handle) throw new Error('Column resize handle is missing');
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y);
  await page.mouse.up();
  await expect(header).toHaveCSS('width', '152px');

  const menu = page.getByRole('button', { name: 'Column A options' });
  await menu.focus();
  await menu.press('Enter');
  await page.getByRole('menuitem', { name: 'Narrow column' }).press('Enter');
  await expect(header).toHaveCSS('width', '136px');
});

test('CLI creates CSV sheets, exports XLSX and imports that workbook', async ({
  request,
}, info) => {
  const csv = info.outputPath('inputs.csv');
  const xlsx = info.outputPath('sheet.xlsx');
  const output = info.outputPath('round-trip.csv');
  await writeFile(csv, '2,"hello, world"\r\n7,"two\nlines"\r\n');
  const create = (file: string) =>
    shelf([
      'create',
      '--workspace',
      'workspace',
      '--type',
      'sheet',
      '--title',
      'Sheet fixture',
      '--description',
      'CLI import',
      '--from',
      file,
    ]);
  const first = await create(csv);
  await shelf(['export', '--artifact', first.artifactId, '--format', 'xlsx', '--output', xlsx]);
  const second = await create(xlsx);
  await shelf(['export', '--artifact', second.artifactId, '--format', 'csv', '--output', output]);
  expect(await readFile(output, 'utf8')).toBe(await readFile(csv, 'utf8'));
  const response = await request.get(`/api/v1/live/artifacts/${second.artifactId}/content`, {
    headers: agent,
  });
  expect((await response.json()).content.cells).toContainEqual({
    row: 2,
    column: 1,
    input: '7',
    value: '7',
  });
});

test('remembers the selected cell and sheet scroll on reload', async ({ page, request }) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(path);
  const grid = page.getByRole('grid');
  await expect(grid).toBeVisible();
  await grid.evaluate((element) => element.scrollTo(300, 520));
  const cell = grid.locator('[aria-rowindex="18"] [role="gridcell"][aria-colindex="7"]');
  await cell.click();
  const initial = await grid.evaluate((element) => ({
    top: element.scrollTop,
    left: element.scrollLeft,
    cell: element.getAttribute('aria-activedescendant'),
  }));
  expect(initial.cell).toBeTruthy();
  expect(initial.cell).toBe(await cell.getAttribute('id'));
  expect(initial.top).toBeGreaterThan(0);
  expect(initial.left).toBeGreaterThan(0);
  await page.reload();
  await expect
    .poll(() =>
      grid.evaluate((element) => ({
        top: element.scrollTop,
        left: element.scrollLeft,
        cell: element.getAttribute('aria-activedescendant'),
      })),
    )
    .toEqual(initial);
});

for (const restored of [false, true]) {
  test(`typed text ${restored ? 'is reported when a restore replaces the sheet' : 'is saved after a reconnect'}`, async ({
    page,
    request,
  }) => {
    expect((await request.post('/test/restore')).ok()).toBe(true);
    const connected = Promise.withResolvers<WebSocketRoute>();
    const resumed = Promise.withResolvers<undefined>();
    let connections = 0;
    await page.routeWebSocket('**/api/v1/live/connect', async (socket) => {
      connections++;
      if (connections > 1) await resumed.promise;
      socket.connectToServer();
      connected.resolve(socket);
    });
    await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
    await page.goto(path);
    const grid = page.getByRole('grid');
    await expect(grid).toHaveAttribute('aria-readonly', 'false');
    const cell = (row: number, column: number) =>
      grid
        .getByRole('row')
        .nth(row)
        .getByRole('gridcell')
        .nth(column - 1);
    await cell(1, 1).click();
    await page.keyboard.type('Draft');
    await (await connected.promise).close({ code: 1012, reason: 'Test restart' });
    const alert = page.getByRole('alert');
    try {
      await expect(alert).toHaveText(
        'The sheet is offline. Your text will be saved when it reconnects.',
      );
      await expect(page.getByRole('textbox', { name: 'Formula bar' })).toHaveValue('Draft');
      await cell(3, 2).click();
      await expect(cell(1, 1)).toHaveText('Draft');
      // Leaving now would lose the held text, so the page asks first.
      expect(
        await page.evaluate(() => {
          const leave = new Event('beforeunload', { cancelable: true });
          window.dispatchEvent(leave);
          return leave.defaultPrevented;
        }),
      ).toBe(true);
      if (restored) expect((await request.post('/test/restore')).ok()).toBe(true);
    } finally {
      resumed.resolve(undefined);
    }
    await expect(grid).toHaveAttribute('aria-readonly', 'false', { timeout: 20_000 });
    if (restored) {
      await expect(alert).toHaveText('The sheet was replaced before this text was saved: Draft');
      await expect(cell(1, 1)).toHaveText('');
      await enter(page, 1, 1, 'Next');
      await expect(alert).toHaveCount(0);
    } else {
      await expect(alert).toHaveCount(0);
      await expect
        .poll(async () => {
          const content = await request.get(`${live}/content`, { headers: agent });
          return (await content.json()).content.cells;
        })
        .toEqual([{ row: 1, column: 1, input: 'Draft', value: 'Draft' }]);
    }
  });
}
