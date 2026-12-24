import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chromium, expect as browserExpect, webkit } from '@playwright/test';
import { createLiveGroupingService, createLiveSealer } from '@shelf/core';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '../../../../../../../packages/postgres/src/index.js';
import { describe, expect, it, vi } from 'vitest';

import { TemporaryContentStore } from '../../../../../../api/src/adapters/temporary-content-store.js';
import { createShelfApp } from '../../../../../../api/src/app.js';
import { MemoryRevisionRepository } from '../../../../../../api/src/adapters/memory-revision-repository.js';
import { MemoryShareRepository } from '../../../../../../api/src/adapters/memory-share-repository.js';
import { createLiveEngineRegistry } from '../../../../../../api/src/live/engines.js';
import {
  boardSnapshotSource,
  createBoardEngine,
  emptyBoardSnapshot,
} from '../../../../../../api/src/live/engines/tldraw/index.js';
import {
  boardSnapshotAssets,
  decodeBoardSnapshot,
} from '../../../../../../api/src/live/engines/tldraw/snapshot.js';

const requireApi = createRequire(new URL('../../../../../../api/package.json', import.meta.url));
const { Pool } = requireApi('pg');
const testUrl = process.env.SHELF_BOARD_BROWSER_POSTGRES_URL ?? process.env.SHELF_TEST_POSTGRES_URL;
const chromiumPath = process.env.SHELF_BOARD_CHROMIUM ?? chromium.executablePath();
const skipReason = !testUrl
  ? 'set SHELF_TEST_POSTGRES_URL to run'
  : [chromiumPath, webkit.executablePath()].every(existsSync)
    ? undefined
    : 'install Chromium and WebKit to run';
const describeBrowser = skipReason ? describe.skip : describe;
const artifactId = 'art_0123456789abcdefghijkl';
const selector = 'boardshare01';
const scope = { installationId: 'installation', workspaceId: 'workspace' };
const build = fileURLToPath(
  new URL('../../../../../test-results/live-board-build/', import.meta.url),
);
const screenshots = fileURLToPath(
  new URL('../../../../../test-results/live-board/', import.meta.url),
);
async function availablePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  return port;
}

function actor(actorId) {
  return {
    kind: actorId === 'agent' ? 'access-credential' : 'human-session',
    id: actorId,
    actorId,
    displayName: actorId === 'owner' ? 'Board owner' : 'Board collaborator',
    installationId: scope.installationId,
    async isActive() {
      return true;
    },
  };
}

const geo = (page) => page.locator('[data-shape-type="geo"]');
const saveStatus = (page) => page.getByLabel('Connection and save status');
const shapeIds = (page) =>
  geo(page).evaluateAll((elements) => elements.map((element) => element.dataset.shapeId).sort());
const lostEdits = (page) =>
  page.getByText('Connection lost before some edits were confirmed.', { exact: false });

function watchBoardPushes(page) {
  const state = { documentClock: -1, outgoing: [] };
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && payload.startsWith('{'))
        state.outgoing.push(JSON.parse(payload));
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const frame = JSON.parse(payload);
      if (frame.type === 'connect') state.documentClock = frame.serverClock;
      for (const event of frame.type === 'data' ? frame.data : [frame]) {
        if (event.type === 'push_result') state.documentClock = event.serverClock;
      }
    });
  });
  return state;
}

async function draw(page, x, y) {
  await page.keyboard.press('r');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 130, y + 90, { steps: 8 });
  await page.mouse.up();
}

async function pasteImage(page) {
  await page.locator('.tl-canvas').evaluate(async (canvas) => {
    const data = new DataTransfer();
    const image = document.createElement('canvas');
    image.width = 80;
    image.height = 60;
    const context = image.getContext('2d');
    context.fillStyle = '#0f65e8';
    context.fillRect(0, 0, image.width, image.height);
    const blob = await new Promise((resolve) => {
      image.toBlob(resolve);
    });
    data.items.add(new File([blob], 'blue.png', { type: 'image/png' }));
    const { left, top } = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: data,
        clientX: left + 500,
        clientY: top + 250,
      }),
    );
  });
}

describeBrowser(skipReason ?? 'Live board canvas on PostgreSQL', () => {
  it('shares editor changes, images and agent cursors with Chromium and WebKit', async () => {
    await promisify(execFile)(
      'pnpm',
      ['exec', 'vite', 'build', '--config', 'src/live/editors/board/testing/vite.config.mjs'],
      { cwd: join(build, '../..') },
    );
    const url = new URL(testUrl);
    const admin = new Pool({ connectionString: url.href });
    const db = `shelf_board_web_${randomBytes(6).toString('hex')}`;
    await admin.query(`create database ${db}`);
    url.pathname = `/${db}`;
    const database = createPostgresDatabase({ connectionString: url.href });
    const pg = new Pool({ connectionString: url.href });
    const repositories = createPostgresLiveRepositories(database);
    const root = await mkdtemp(join(tmpdir(), 'shelf-board-web-'));
    const store = new TemporaryContentStore(root);
    const now = () => new Date();
    const errors = [];
    const onError = (error) => errors.push(error);
    const sealer = createLiveSealer({
      contentStore: store,
      contentReader: store,
      source: boardSnapshotSource,
    });
    const scheduled = new Set();
    const grouping = createLiveGroupingService({
      repositories,
      sealer,
      now,
      onError,
      schedule(delay, run) {
        const timer = setTimeout(() => {
          const pending = run().catch(onError);
          scheduled.add(pending);
          void pending.then(() => scheduled.delete(pending));
        }, delay);
        return () => clearTimeout(timer);
      },
    });
    const browsers = [];
    let app;
    let disabledApp;
    try {
      await mkdir(screenshots, { recursive: true });
      await migratePostgresToLatest(database);
      await pg.query(
        "insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id) values ($1, 'live', 'Board', $2, $3)",
        [artifactId, scope.workspaceId, scope.installationId],
      );
      await repositories.initialize({
        artifactId,
        liveType: 'board',
        editMode: 'open',
        engineVersion: '5.6.2',
        state: emptyBoardSnapshot(),
      });
      const revisions = new MemoryRevisionRepository();
      const shares = new MemoryShareRepository(revisions);
      const share = {
        ...scope,
        shareId: 'shr_0123456789abcdefghijkl',
        artifactId,
        accessType: 'public',
        publicCode: selector,
        target: { mode: 'latest' },
        commentPolicy: 'off',
        createdByActorId: 'owner',
        createdAt: now().toISOString(),
        expiresAt: null,
        maxSessions: null,
        sessionsUsed: 0,
        revokedAt: null,
        revokedByActorId: null,
      };
      vi.spyOn(shares, 'findShareByPublicCode').mockImplementation(async (code) =>
        code === selector ? share : undefined,
      );
      const agentCommit = Promise.withResolvers();
      const imageCommit = Promise.withResolvers();
      const finishBrokenCommit = Promise.withResolvers();
      const reconnectSecond = Promise.withResolvers();
      const injectedFailure = new Error('Board fixture failed to commit.');
      let failCollaboratorCommit = false;
      let holdCollaboratorTicket = false;
      let holdImageCommit = false;
      let imageCommitStarted = false;
      const board = createBoardEngine(
        {
          repositories: {
            ...repositories,
            transaction: (artifact, run) =>
              repositories.transaction(artifact, (tx) =>
                run({ ...tx, isMemberAuthorityActive: async () => true }),
              ),
          },
          grouping: {
            ...grouping,
            async recordUpdate(tx, update) {
              if (update.actorId === 'agent') await agentCommit.promise;
              if (update.actorId === 'collaborator' && failCollaboratorCommit) {
                await finishBrokenCommit.promise;
                failCollaboratorCommit = false;
                throw injectedFailure;
              }
              if (update.actorId === 'owner' && holdImageCommit) {
                const stored = await tx.readState(artifactId);
                if (
                  stored &&
                  boardSnapshotAssets(decodeBoardSnapshot(stored.state.state), artifactId).length >
                    0
                ) {
                  imageCommitStarted = true;
                  await imageCommit.promise;
                }
              }
              await grouping.recordUpdate(tx, update);
            },
          },
          now,
          onError,
        },
        'server-test-only',
      );
      const port = await availablePort();
      const origin = `http://127.0.0.1:${port}`;
      const options = {
        stagingRoot: root,
        contentStore: store,
        contentReader: store,
        webRoot: build,
        dashboardAccess: {},
        revisionRepository: revisions,
        shareRepository: shares,
        authenticator: {
          async authenticate() {},
          async authenticateLive(request) {
            if (['owner', 'collaborator'].includes(request.headers.authorization)) {
              return actor(request.headers.authorization);
            }
          },
        },
        authorizer: { async authorize() {} },
      };
      await copyFile(
        join(build, 'src/live/editors/board/testing/board.html'),
        join(build, 'index.html'),
      );
      app = await createShelfApp({
        ...options,
        tldrawLicenseKey: 'server-test-only',
        live: {
          origin,
          engines: createLiveEngineRegistry(),
          board,
          artifacts: {
            async findActiveLiveArtifact(id) {
              const settings = await repositories.getSettings(id);
              if (settings !== undefined) return { ...settings, engine: 'tldraw', ...scope };
            },
            async mayEdit(_artifact, authority) {
              return ['owner', 'collaborator', 'agent'].includes(authority.actorId);
            },
          },
        },
      });
      await app.listen({ host: '127.0.0.1', port });

      for (const engine of [chromium, webkit]) {
        browsers.push(
          await engine.launch(
            engine === chromium && process.env.SHELF_BOARD_CHROMIUM
              ? { executablePath: process.env.SHELF_BOARD_CHROMIUM }
              : {},
          ),
        );
      }
      const [chrome, safari] = browsers;
      const owner = async (browser, name) => {
        const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
        const pushes = watchBoardPushes(page);
        await page.route('**/api/v1/live/**', async (route) => {
          if (
            name === 'collaborator' &&
            holdCollaboratorTicket &&
            route.request().url().endsWith('/tickets')
          )
            await reconnectSecond.promise;
          await route.continue({
            headers: { ...route.request().headers(), authorization: name },
          });
        });
        await page.goto(`${origin}/app/board-test`);
        await browserExpect(page.locator('.tl-canvas')).toBeVisible();
        return { page, pushes };
      };
      const [{ page: first, pushes: firstPushes }, { page: second, pushes: secondPushes }] =
        await Promise.all([owner(chrome, 'owner'), owner(safari, 'collaborator')]);
      const visitor = await safari.newPage({ viewport: { width: 1100, height: 760 } });
      await visitor.goto(`${origin}/app/board-test?share=${selector}`);
      await browserExpect(visitor.locator('.tl-canvas')).toBeVisible();
      await browserExpect(visitor.getByText('Read-only', { exact: true }).first()).toBeVisible();

      await draw(first, 310, 230);
      await Promise.all(
        [first, second, visitor].map((page) => browserExpect(geo(page)).toHaveCount(1)),
      );
      await draw(second, 510, 270);
      await Promise.all(
        [first, second, visitor].map((page) => browserExpect(geo(page)).toHaveCount(2)),
      );
      await draw(visitor, 740, 280);
      await browserExpect(geo(visitor)).toHaveCount(2);
      await browserExpect(first.getByLabel('Connection and save status')).toHaveText('Saved');

      const uploaded = first.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().endsWith('/assets'),
      );
      const visitorImageRequests = [];
      visitor.on('request', (request) => {
        if (request.url().includes('/live/assets/')) visitorImageRequests.push(request);
      });
      holdImageCommit = true;
      try {
        await pasteImage(first);
        expect((await uploaded).status()).toBe(201);
        await browserExpect(visitor.locator('[data-shape-type="image"]')).toHaveCount(1);
        await browserExpect(second.locator('img.tl-image')).toBeVisible();
        await browserExpect.poll(() => imageCommitStarted).toBe(true);
        expect(visitorImageRequests).toEqual([]);
      } finally {
        holdImageCommit = false;
        imageCommit.resolve();
      }
      for (const page of [second, visitor]) {
        const image = page.locator('img.tl-image');
        await browserExpect(image).toBeVisible();
        await browserExpect
          .poll(() => image.evaluate((element) => element.naturalWidth))
          .toBeGreaterThan(0);
      }
      const responses = await Promise.all(
        visitorImageRequests.map((request) => request.response()),
      );
      expect(responses.some((response) => response?.ok())).toBe(true);
      expect(responses.map((response) => response?.status())).not.toContain(404);

      const presence = (page) => page.getByRole('list', { name: 'Present collaborators' });
      await browserExpect(presence(first)).toContainText('Board collaborator');
      await browserExpect(presence(second)).toContainText('Board owner');
      await browserExpect(presence(visitor)).toContainText('Board owner');
      await browserExpect(presence(visitor)).toContainText('Board collaborator');

      await first.mouse.move(420, 320);
      await second.mouse.move(560, 320);
      const humanTag = (page, name) => page.locator('.tl-nametag').filter({ hasText: name });
      await browserExpect(humanTag(first, 'Board collaborator')).toHaveAttribute(
        'style',
        /background-color: var\(--warning\)/,
      );
      await browserExpect(humanTag(second, 'Board owner')).toHaveAttribute(
        'style',
        /background-color: var\(--action-ink\)/,
      );

      let edit;
      try {
        edit = board.applyBoardOperations({
          artifactId,
          actorId: 'agent',
          authority: actor('agent'),
          idempotencyKey: 'cursor-proof',
          name: 'Shelf Agent',
          status: 'Updating the board',
          operations: [
            {
              op: 'createShapes',
              shapes: [
                {
                  shapeId: 'review',
                  shape: { type: 'geo', props: { text: 'Review' }, x: 400, y: 280 },
                },
              ],
            },
          ],
        });
        void edit.catch(() => undefined);
        await Promise.all(
          [first, second].map(async (page, i) => {
            const cursor = page.locator('.live-board-agent-label');
            await browserExpect(cursor).toBeVisible({ timeout: 3500 });
            await browserExpect(cursor).toContainText('Shelf Agent');
            await browserExpect(cursor).toContainText('Updating the board');
            await browserExpect(presence(page)).toContainText('Shelf Agent');
            await browserExpect(presence(page)).toContainText('Updating the board');
            await browserExpect(cursor).toHaveCSS('white-space', 'nowrap');
            for (const line of [0, 1]) {
              expect(
                await cursor
                  .locator(':scope > span')
                  .nth(line)
                  .evaluate((element) => element.scrollWidth <= element.clientWidth),
              ).toBe(true);
            }
            await page.screenshot({
              path: join(screenshots, i === 0 ? 'chromium.png' : 'webkit.png'),
            });
            const widthAt100 = (await cursor.boundingBox()).width;
            await page.keyboard.press('Equal');
            await browserExpect(page.getByTestId('minimap.zoom-menu-button')).toContainText('200%');
            await browserExpect(cursor).toBeInViewport();
            await browserExpect
              .poll(async () => Math.abs((await cursor.boundingBox()).width - widthAt100))
              .toBeLessThan(1);
            await page.screenshot({
              path: join(screenshots, i === 0 ? 'chromium-200.png' : 'webkit-200.png'),
            });
          }),
        );
      } finally {
        agentCommit.resolve();
        await edit;
      }
      await Promise.all(
        [first, second, visitor].map((page) =>
          browserExpect(geo(page).filter({ hasText: 'Review' })).toHaveCount(1),
        ),
      );
      await visitor.screenshot({ path: join(screenshots, 'visitor.png') });

      disabledApp = await createShelfApp(options);
      const disabledOrigin = await disabledApp.listen({ host: '127.0.0.1', port: 0 });
      const disabled = await chrome.newPage();
      await disabled.goto(`${disabledOrigin}/app/board-test`);
      await browserExpect(
        disabled.getByText('Whiteboards need a tldraw license key.'),
      ).toBeVisible();
      await browserExpect(disabled.locator('.tl-canvas')).toHaveCount(0);
      await disabled.screenshot({ path: join(screenshots, 'disabled.png') });
      expect(errors).toEqual([]);

      try {
        await browserExpect(saveStatus(second)).toHaveText('Saved');
        const originalClock = secondPushes.documentClock;
        const originalShapes = await shapeIds(second);
        await Promise.all([first, second].map((page) => page.keyboard.press('Minus')));
        failCollaboratorCommit = true;
        holdCollaboratorTicket = true;
        await draw(second, 710, 360);
        await browserExpect(geo(first)).toHaveCount(originalShapes.length + 1);
        await browserExpect.poll(() => secondPushes.documentClock).toBeGreaterThan(originalClock);
        const lostClock = secondPushes.documentClock;
        const lostShape = (await shapeIds(second)).find((id) => !originalShapes.includes(id));
        expect(lostShape).toBeDefined();
        await browserExpect(saveStatus(second)).toHaveText('Saving…');
        finishBrokenCommit.resolve();
        await browserExpect.poll(() => errors).toContain(injectedFailure);
        await browserExpect.poll(() => shapeIds(first)).toEqual(originalShapes);

        await browserExpect(saveStatus(second)).toHaveText('Offline');
        await browserExpect(second.getByText('Read-only', { exact: true }).first()).toBeVisible();
        const offlineShapes = await shapeIds(second);
        await draw(second, 390, 470);
        expect(await shapeIds(second)).toEqual(offlineShapes);

        for (let index = 0; index < 4 && firstPushes.documentClock < lostClock; index += 1) {
          await draw(first, 720 + index * 30, 220 + index * 45);
          await browserExpect(saveStatus(first)).toHaveText('Saved');
        }
        expect(firstPushes.documentClock).toBeGreaterThanOrEqual(lostClock);
        const replacement = await shapeIds(first);
        expect(replacement).not.toContain(lostShape);
        holdCollaboratorTicket = false;
        reconnectSecond.resolve();
        await browserExpect.poll(() => shapeIds(second)).toEqual(replacement);
        await browserExpect(lostEdits(first)).toHaveCount(0);
        await browserExpect(lostEdits(second)).toBeVisible();
        const beforeNextSave = await repositories.readState(artifactId);
        await draw(second, 390, 470);
        await browserExpect(geo(first)).toHaveCount(replacement.length + 1);
        await browserExpect.poll(() => shapeIds(first)).toEqual(await shapeIds(second));
        await browserExpect
          .poll(async () => (await repositories.readState(artifactId)).state.committedSequence)
          .toBeGreaterThan(beforeNextSave.state.committedSequence);
        await browserExpect(saveStatus(second)).toHaveText('Saved');
        await browserExpect(lostEdits(second)).toBeVisible();
        const committed = await repositories.readState(artifactId);
        const durableShapes = decodeBoardSnapshot(committed.state.state)
          .documents.map(({ state }) => state)
          .filter((record) => record.typeName === 'shape' && record.type === 'geo')
          .map(({ id }) => id)
          .sort();
        expect(await shapeIds(second)).toEqual(durableShapes);

        const camera = (page) =>
          page.locator('.tl-html-layer.tl-shapes').evaluate((layer) => layer.style.transform);
        const baseline = await owner(chrome, 'owner');
        const startingCamera = await camera(baseline.page);
        await baseline.page.keyboard.press('Minus');
        await browserExpect(baseline.page.getByTestId('minimap.zoom-menu-button')).toContainText(
          '50%',
        );
        await browserExpect
          .poll(async () => (await camera(baseline.page)).split(' ')[0])
          .toBe('scale(0.5)');
        const savedCamera = await camera(baseline.page);
        expect(savedCamera).not.toBe(startingCamera);
        await baseline.page.reload();
        await browserExpect(baseline.page.getByTestId('minimap.zoom-menu-button')).toContainText(
          '50%',
        );
        // The restored offset can differ from the saved one by a rounding step.
        const numbers = (transform) => transform.match(/-?[\d.]+/gu).map(Number);
        const saved = numbers(savedCamera);
        for (const [index, value] of numbers(await camera(baseline.page)).entries())
          expect(value).toBeCloseTo(saved[index], 1);

        // A fresh connection still has its ordinary handshake and initial presence.
        // The restored camera must not change that presence or add a push.
        const control = await owner(chrome, 'owner');
        await browserExpect
          .poll(() => control.pushes.outgoing.filter((frame) => frame.type === 'push').length)
          .toBeGreaterThan(0);
        const outgoing = (frames) =>
          frames
            .slice(frames.findLastIndex((frame) => frame.type === 'connect'))
            .filter((frame) => frame.type === 'push')
            .map((frame) => ({ diff: frame.diff, presence: frame.presence }));
        await browserExpect
          .poll(() => outgoing(baseline.pushes.outgoing).length)
          .toBe(outgoing(control.pushes.outgoing).length);
        for (const { diff, presence: update } of outgoing(baseline.pushes.outgoing)) {
          expect(diff).toBeUndefined();
          expect(update?.[1]?.camera).toBeNull();
        }
        expect(await camera(control.page)).toBe(startingCamera);
        expect((await repositories.readState(artifactId)).state.committedSequence).toBe(
          committed.state.committedSequence,
        );
      } finally {
        finishBrokenCommit.resolve();
        reconnectSecond.resolve();
      }
    } finally {
      await Promise.all(browsers.map((browser) => browser.close()));
      await disabledApp?.close();
      await app?.close();
      grouping.close();
      await Promise.all(scheduled);
      await pg.end();
      await database.destroy();
      await admin.query(`drop database ${db}`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
