import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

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
      left.locator('.sheet-cursor').filter({ hasText: 'Updating the sheet' }).first(),
    ).toBeVisible();
    await left.screenshot({ path: info.outputPath('sheet-agent.png') });
    const edited = await edits;
    expect(edited.ok(), await edited.text()).toBe(true);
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
      await expect(bound).toHaveText('91', { timeout: 12_000 });
      await expect(bound).toHaveAttribute('data-readonly', 'true');
    }
    const deletion = await edit(request, [{ op: 'deleteRows', before: 'A1', count: 1 }]);
    expect(await deletion.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST', message: 'Deleting rows and columns is disabled.' },
    });
    await visitor.screenshot({ path: info.outputPath('sheet-visitor.png') });
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([left.close(), right.close(), visitor.close()]);
  }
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
