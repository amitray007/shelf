import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { RoomSnapshot } from '@tldraw/sync-core';
import pg from 'pg';
import { openBoardSnapshot } from './rooms.ts';

const api = `http://localhost:${process.env.S2_API_PORT ?? 5858}`;
const db = new pg.Pool({
  connectionString: process.env.S2_DATABASE_URL ?? 'postgres://shelf:shelf@localhost:55432/shelf',
});
const startEdit = {
  op: 'create',
  id: 'agent-box',
  label: 'Agent rectangle',
  geo: 'rectangle',
  x: 500,
  y: 280,
  w: 180,
  h: 95,
};
const drawSelector = '.tl-shape[data-shape-type="draw"]:not(.tl-shape-background)';
const imageSelector = '.tl-shape[data-shape-type="image"] img.tl-image';
const drawTool = (page: Page) => page.getByRole('button', { name: /^Draw —/ });
const agentShape = (page: Page) => page.locator('[data-shape-id="shape:agent-box"]');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAFUlEQVR4nGO4KGpAEmIY1TCqATsCAPwN0IHdZwEpAAAAAElFTkSuQmCC',
  'base64',
);

let server: ChildProcess | undefined;
let logs: string;
let assetDir: string;

async function startServer() {
  logs = '';
  server = spawn(process.execPath, ['server.ts'], {
    env: { ...process.env, S2_ASSET_DIR: assetDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', (chunk) => {
    logs += chunk;
  });
  server.stderr?.on('data', (chunk) => {
    logs += chunk;
  });
  await expect
    .poll(async () => {
      if (server?.exitCode !== null) return logs;
      try {
        return (await fetch(`${api}/health`)).status;
      } catch {
        return 0;
      }
    })
    .toBe(200);
}

async function stopServer(signal: NodeJS.Signals) {
  const child = server;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  const [code, received] = await exited;
  expect(signal === 'SIGTERM' ? code : received).toBe(signal === 'SIGTERM' ? 0 : signal);
}

async function snapshot(id: string): Promise<RoomSnapshot> {
  const response = await fetch(`${api}/boards/${id}/snapshot`);
  expect(response.status).toBe(200);
  return response.json();
}

async function edit(id: string, payload: object) {
  const response = await fetch(`${api}/boards/${id}/edits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  expect(response.status, await response.text()).toBe(200);
}

function measure(name: string, start: number) {
  console.log(`${name} = ${Math.round(performance.now() - start)} ms`);
}

test.beforeEach(async () => {
  assetDir = await mkdtemp(join(tmpdir(), 'shelf-s2-assets-'));
  await startServer();
});

test.afterEach(async () => {
  const testInfo = test.info();
  try {
    await stopServer('SIGTERM');
    if (testInfo.status !== testInfo.expectedStatus) {
      console.error(logs);
      await testInfo.attach('server log', { body: logs, contentType: 'text/plain' });
    }
  } finally {
    await rm(assetDir, { recursive: true, force: true });
  }
});

test.afterAll(() => db.end());

test('two browsers draw, see presence and assets, receive agent edits, and reconnect after a crash', async ({
  browser,
}) => {
  const board = randomUUID();
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    // Fail any cloud dependency by blocking it, and assert the graph stayed on localhost.
    const externalRequests: string[] = [];
    for (const context of [ctxA, ctxB]) {
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === 'localhost') {
          await route.continue();
        } else {
          externalRequests.push(url.href);
          await route.abort();
        }
      });
    }
    const [a, b] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    for (const page of [a, b]) {
      page.on('pageerror', (err) => {
        logs += `\nBrowser error: ${err.stack}\n`;
      });
      page.on('console', (message) => {
        if (message.type() === 'error') logs += `\nBrowser console: ${message.text()}\n`;
      });
    }
    const start = performance.now();
    await Promise.all([a.goto(`/?board=${board}&name=Ada`), b.goto(`/?board=${board}&name=Bea`)]);
    await Promise.all([expect(drawTool(a)).toBeVisible(), expect(drawTool(b)).toBeVisible()]);
    measure('cold dual editor ready', start);
    expect(logs.match(/"msg":"Loaded board"/g)).toHaveLength(1);

    const cursorStart = performance.now();
    await a.mouse.move(240, 220, { steps: 4 });
    await expect(b.locator('.tl-collaborator__cursor')).toContainText('Ada');
    await expect(b.locator('.tl-collaborator__cursor')).toBeVisible();
    measure('browser cursor', cursorStart);

    await drawTool(a).click();
    await a.mouse.move(240, 220);
    await a.mouse.down();
    await a.mouse.move(365, 305, { steps: 10 });
    const drawStart = performance.now();
    await a.mouse.up();
    await expect(a.locator(drawSelector)).toHaveCount(1);
    await expect(b.locator(drawSelector)).toHaveCount(1);
    measure('browser stroke', drawStart);

    const createStart = performance.now();
    await edit(board, startEdit);
    for (const page of [a, b]) {
      await expect(agentShape(page)).toHaveText('Agent rectangle');
      await expect(agentShape(page)).toBeVisible();
    }
    measure('agent creation', createStart);
    await edit(board, { op: 'update', id: 'agent-box', x: 535, label: 'Agent revised' });
    for (const page of [a, b]) await expect(agentShape(page)).toHaveText('Agent revised');
    const updated = await snapshot(board);
    expect(
      updated.documents.find(({ state }) => state.id === 'shape:agent-box')?.state,
    ).toMatchObject({
      x: 535,
      y: 280,
      props: { w: 180, h: 95, geo: 'rectangle' },
    });
    await edit(board, { op: 'delete', id: 'agent-box' });
    for (const page of [a, b]) await expect(agentShape(page)).toHaveCount(0);

    const uploaded = a.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === '/uploads',
    );
    const imageStart = performance.now();
    const choosingFile = a.waitForEvent('filechooser');
    await a.getByRole('button', { name: /^Media —/ }).click();
    const chooser = await choosingFile;
    await chooser.setFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: png });
    const upload = await uploaded;
    expect(upload.status()).toBe(201);
    const image = b.locator(imageSelector);
    await expect(image).toBeVisible();
    await expect
      .poll(() =>
        image.evaluate((element: HTMLImageElement) => [
          element.naturalWidth,
          element.naturalHeight,
        ]),
      )
      .toEqual([16, 12]);
    measure('upload to remote image decode', imageStart);
    const imageUrl = `/uploads/${createHash('sha256').update(png).digest('hex')}.png`;
    expect(await upload.json()).toEqual({ src: imageUrl });
    const download = await ctxB.request.get(imageUrl);
    expect(download.headers()['content-type']).toBe('image/png');
    expect(await download.body()).toEqual(png);

    const sealed = await snapshot(board);
    expect(
      sealed.documents
        .filter(({ state }) => state.typeName === 'shape')
        .map(({ state }) => 'type' in state && state.type)
        .sort(),
    ).toEqual(['draw', 'image']);
    expect(sealed.tombstones).toHaveProperty('shape:agent-box');
    expect(sealed.documents.some(({ state }) => state.typeName === 'instance_presence')).toBe(
      false,
    );
    const json = JSON.stringify(sealed);
    console.log(`sealed snapshot = ${Buffer.byteLength(json)} bytes`);
    const fresh = openBoardSnapshot(JSON.parse(json));
    try {
      expect(fresh.storage.getSnapshot()).toEqual(sealed);
    } finally {
      fresh.room.close();
    }

    const persistStart = performance.now();
    await expect
      .poll(
        async () => {
          const result = await db.query('select snapshot from board_rooms where board_id = $1', [
            board,
          ]);
          return result.rows[0]?.snapshot;
        },
        { intervals: [20, 30, 50, 100] },
      )
      .toEqual(sealed);
    measure('wait for final PostgreSQL snapshot', persistStart);

    const restart = performance.now();
    await stopServer('SIGKILL');
    await startServer();
    await edit(board, { ...startEdit, id: 'after-crash', label: 'Reconnected' });
    for (const page of [a, b]) {
      await expect(page.locator('[data-shape-id="shape:after-crash"]')).toHaveText('Reconnected');
      await expect(page.locator(drawSelector)).toHaveCount(1);
    }
    measure('crash, restart, reconnect and render edit', restart);

    await b.reload();
    await expect(b.locator(drawSelector)).toHaveCount(1);
    await expect(b.locator('[data-shape-id="shape:after-crash"]')).toHaveText('Reconnected');
    await expect
      .poll(() =>
        b.locator(imageSelector).evaluate((element: HTMLImageElement) => element.naturalWidth),
      )
      .toBe(16);
    expect((await snapshot(board)).documents).toEqual(expect.arrayContaining(sealed.documents));
    expect(externalRequests).toEqual([]);
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});

test('an idle room unloads after 60 seconds and reloads from PostgreSQL', async ({ page }) => {
  test.setTimeout(85_000);
  const board = randomUUID();
  await page.goto(`/?board=${board}&name=Idle`);
  await expect(drawTool(page)).toBeVisible();
  await edit(board, startEdit);
  await expect(agentShape(page)).toHaveText('Agent rectangle');
  const sealed = await snapshot(board);
  const disconnect = performance.now();
  await page.close();
  function eventTime(message: string) {
    const entry = logs
      .split('\n')
      .find((line) => line.includes(`"boardId":"${board}","msg":"${message}"`));
    return entry ? Number(JSON.parse(entry).time) : 0;
  }
  await expect
    .poll(() => eventTime('Last board session removed'), { timeout: 12_000 })
    .toBeGreaterThan(0);
  measure('tldraw session grace observed after disconnect', disconnect);
  await expect.poll(() => eventTime('Unloaded idle board'), { timeout: 66_000 }).toBeGreaterThan(0);
  const idleDuration = eventTime('Unloaded idle board') - eventTime('Last board session removed');
  expect(idleDuration).toBeGreaterThanOrEqual(59_990);
  expect(idleDuration).toBeLessThan(62_000);
  console.log(`server idle duration = ${idleDuration} ms`);
  const reload = performance.now();
  expect(await snapshot(board)).toEqual(sealed);
  measure('idle room load and snapshot round-trip', reload);
  expect(logs).toContain(`"boardId":"${board}","restored":true,"msg":"Loaded board"`);
});
