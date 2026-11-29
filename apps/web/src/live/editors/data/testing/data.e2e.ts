import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, type Page, test } from '@playwright/test';

const exec = promisify(execFile);
const cwd = resolve(import.meta.dirname, '../../../../../../..');
const origin = 'http://127.0.0.1:43982';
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

async function addTile(page: Page, type: string, title: string) {
  await page.getByRole('button', { name: 'Add tile' }).click();
  await page.getByLabel('Tile title').fill(title);
  await page.getByLabel('Tile type').selectOption(type);
  await page.getByLabel('Slot name').fill('revenue');
  await expect(page.getByText(/Slot fields:/u)).toBeVisible();
  await page.getByRole('button', { name: 'Save tile' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
}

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
    await writeFile(rows, JSON.stringify([{ label, value }]));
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
    await push('January', 43);
    expect((await request.get(slot)).status()).toBe(401);
    expect(await (await request.get(`${slot}?version=1`, { headers })).json()).toMatchObject({
      version: 1,
      rows: [{ label: 'January', value: 43 }],
    });
    const signedIn = await page.request.post('/api/auth/sign-in/email', {
      headers: { origin },
      data: { email: 'owner@example.test', password: 'data-browser-fixture-password' },
    });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    const owner = await page.goto(`/app/w/workspace-main/artifacts/${artifactId}/live`);
    expect(owner?.headers()['content-security-policy']).not.toContain('unsafe-eval');
    await exec(process.execPath, ['apps/cli/test/live-data-mcp-roundtrip.mjs', artifactId], {
      cwd,
    });
    await expect(page.getByRole('heading', { name: 'Revenue by month' })).toBeVisible();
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
    const read = await cli('read', ['--format', 'json']);
    expect(JSON.parse(read.stdout)).toMatchObject({
      content: { layout: { 'revenue-chart': position } },
    });
    await addTile(page, 'kpi', 'Latest revenue');
    await expect(page.locator('.data-kpi')).toHaveText('43');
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
    await expect(chartLabel(pinned, 'January')).toBeVisible();
    await expect(latest.getByRole('button', { name: 'Add tile' })).toHaveCount(0);
    const start = performance.now();
    await push('February', 72);
    await expect(chartLabel(latest, 'February')).toBeVisible({ timeout: 1800 });
    const redrawMs = Math.round(performance.now() - start);
    process.stdout.write(`${testInfo.project.name} CLI push to chart redraw: ${redrawMs} ms\n`);
    expect(redrawMs).toBeLessThan(2000);
    await expect(latest.locator('.data-kpi')).toHaveText('72');
    expect((await request.get(`${slot}?version=1`, { headers })).ok()).toBe(false);
    expect(await (await request.get(pinnedPath)).json()).toMatchObject({
      version: 1,
      rows: [{ label: 'January', value: 43 }],
    });
    await expect(chartLabel(pinned, 'January')).toBeVisible();
    await expect(pinned.locator('.data-kpi')).toHaveText('43');
    await expect(push('March', 'wrong')).rejects.toMatchObject({
      code: 5,
      stderr: expect.stringContaining('INVALID_REQUEST'),
    });
    await expect(chartLabel(latest, 'February')).toBeVisible();
    expect(pinnedSockets).toEqual([]);
    expect(browserErrors).toEqual([]);
    await mkdir(reportDir, { recursive: true });
    await page.screenshot({ path: join(reportDir, `${testInfo.project.name}-owner.png`) });
    await latest.screenshot({ path: join(reportDir, `${testInfo.project.name}-latest.png`) });
    await pinned.screenshot({ path: join(reportDir, `${testInfo.project.name}-pinned.png`) });
  } finally {
    await guest.close();
    await rm(temp, { recursive: true, force: true });
  }
});
