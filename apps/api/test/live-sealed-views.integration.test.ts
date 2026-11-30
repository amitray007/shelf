import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { liveDocField, liveImageAssets } from '@shelf/core/live/doc';
import { Client, Pool } from 'pg';
import { LocalContentStorage } from '@shelf/storage';
import { PostgresAuthRepository } from '@shelf/postgres';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

import { createShelfServer, type ShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';
import { AuthFirstYjsProvider } from '../src/live/engines/yjs/provider.js';
import { evaluateSheet } from '../dist/live/sheets/evaluation.js';

vi.mock('../src/live/sheets/evaluation.js', () => import('../dist/live/sheets/evaluation.js'));

const cwd = resolve(import.meta.dirname, '../../..');
const exec = promisify(execFile);
const postgres = process.env.SHELF_TEST_POSTGRES_URL;
const browserEnabled = process.env.SHELF_LIVE_BROWSER === '1';
const ownerPassword = 'sealed-views-fixture-password';

async function availablePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address.');
  await new Promise<void>((done) => {
    socket.close(() => done());
  });
  return address.port;
}

async function withShelf(
  prove: (origin: string, token: string, databaseUrl: string) => Promise<void>,
  options: {
    maxConnections?: number;
    retentionIntervalMs?: number;
    beforeStart?: (app: ShelfServer['app']) => void;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'shelf-sealed-views-'));
  const database = `shelf_fx9_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: postgres });
  const databaseUrl = new URL(postgres as string);
  databaseUrl.pathname = `/${database}`;
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl.href,
    SHELF_LIVE_AGENT_PACING: 'off',
    SHELF_STORAGE_DRIVER: 'local',
    SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
    SHELF_INSTALLATION_ID: 'installation-main',
    SHELF_AUTH_BASE_URL: origin,
    SHELF_LIVE_DASHBOARD_ORIGIN: origin,
    SHELF_AUTH_SECRET: 'sealed-views-auth-secret-at-least-32-characters',
    SHELF_SHARE_SIGNING_KEY: 'sealed-views-signing-secret-at-least-32-characters',
    SHELF_PRIVACY_KEY: 'sealed-views-privacy-secret-at-least-32-characters',
    SHELF_WEB_ROOT: join(cwd, 'apps/web/dist'),
    SHELF_LIVE_SHEETS: 'true',
    SHELF_TLDRAW_LICENSE_KEY: 'server-test-only',
  };
  const operator = (args: string[]) =>
    exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], { cwd, env });
  let server: Awaited<ReturnType<typeof createShelfServer>> | undefined;
  try {
    await admin.query(`create database ${database}`);
    await operator(['migrate']);
    const password = join(root, 'owner-password');
    await writeFile(password, ownerPassword, { mode: 0o600 });
    const grants = [
      '--grant',
      'workspace-main:file.publish',
      '--grant',
      'workspace-main:live.edit',
      '--grant',
      'workspace-main:revision.read',
    ];
    await operator([
      'owner',
      'bootstrap',
      '--email',
      'owner@example.test',
      '--name',
      'Owner',
      '--password-file',
      password,
      ...grants,
    ]);
    const { stdout } = await operator(['credential', 'issue', '--name', 'Fixture', ...grants]);
    const { token } = JSON.parse(stdout) as { token: string };
    const config = await loadShelfServerConfig(env);
    if (options.maxConnections !== undefined)
      config.persistence.postgres.maxConnections = options.maxConnections;
    if (options.retentionIntervalMs !== undefined)
      config.artifactRetentionCleanup = { intervalMs: options.retentionIntervalMs };
    server = await createShelfServer({ ...config, port }, { grouping: { idleMs: 120_000 } });
    options.beforeStart?.(server.app);
    await server.start();
    await prove(origin, token, databaseUrl.href);
  } finally {
    try {
      await server?.close();
      // Let PostgreSQL finish closing pooled sockets before dropping the database.
      await admin.query(`drop database if exists ${database}`);
    } finally {
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }
}

function member(origin: string, token: string) {
  const auth = { authorization: `Bearer ${token}` };
  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    headers = {},
    signal?: AbortSignal,
  ) =>
    fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...auth,
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
  const send = async (path: string, body?: unknown, headers = {}) => {
    const response = await request(path, 'POST', body, headers);
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.json();
  };
  return { request, send };
}

function livePeer(origin: string, artifactId: string, ticket: string) {
  const document = new Y.Doc();
  const saved: string[] = [];
  const socket = new HocuspocusProviderWebsocket({
    url: `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
    autoConnect: false,
    maxAttempts: 1,
    WebSocketPolyfill: class extends WebSocket {
      constructor(url: string) {
        super(url, { origin });
      }
    },
  });
  const provider = new AuthFirstYjsProvider({
    document,
    name: artifactId,
    token: ticket,
    websocketProvider: socket,
    onStateless: ({ payload }) => saved.push(payload),
    onClose: () => socket.disconnect(),
  });
  provider.attach();
  void socket.connect().catch(() => undefined);
  return {
    document,
    saved,
    ready: () => vi.waitFor(() => expect(provider.isSynced).toBe(true)),
    close() {
      provider.destroy();
      socket.destroy();
      document.destroy();
    },
  };
}

async function interleaveSlotRead(
  artifactId: string,
  read: () => Promise<Response>,
  between: () => Promise<void>,
) {
  const query = Client.prototype.query;
  const reached = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  let paused = false;
  const hook = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    const [sql, parameters] = args;
    if (
      !paused &&
      typeof sql === 'string' &&
      Array.isArray(parameters) &&
      parameters[0] === artifactId &&
      sql.includes('order by version desc limit 1')
    ) {
      paused = true;
      reached.resolve(undefined);
      return resume.promise.then(() => Reflect.apply(query, this, args));
    }
    return Reflect.apply(query, this, args);
  });
  const reading = read();
  try {
    await Promise.race([
      reached.promise,
      reading.then((response) => {
        throw new Error(`Read finished before the barrier (${response.status}).`);
      }),
    ]);
    await between();
  } finally {
    resume.resolve(undefined);
    hook.mockRestore();
  }
  return reading;
}

async function slotFixture(
  origin: string,
  token: string,
  liveType: 'data' | 'sheet',
  retainVersions: number,
) {
  const { request, send } = member(origin, token);
  const { artifactId } = await send('/live/artifacts', {
    liveType,
    workspaceId: 'workspace-main',
    title: 'Slot visitor',
    description: 'Working data stays bound to the projection that authorized it',
    slots: [
      {
        slotName: 'counts',
        mode: 'replace',
        retainVersions,
        schema: { type: 'object', properties: { count: { type: 'integer' } } },
      },
    ],
  });
  const live = `/live/artifacts/${artifactId}`;
  const push = (count: number, extra = {}, additionalRows: object[] = []) =>
    send(`${live}/slots/counts/versions`, {
      idempotencyKey: randomUUID(),
      rows: [{ count, ...extra }, ...additionalRows],
    });
  const edit = (operation: object) =>
    send(`${live}/edits`, {
      liveType,
      operations: [operation],
      idempotencyKey: randomUUID(),
    });
  const bind = (title = 'Counts') =>
    edit(
      liveType === 'data'
        ? {
            op: 'upsertTile',
            tileId: 'counts',
            tile: {
              type: 'chart',
              title,
              slot: 'counts',
              spec: { mark: 'bar', encoding: { y: { field: 'count', type: 'quantitative' } } },
            },
          }
        : { op: 'bindRange', start: 'A1', end: 'A1', slot: 'counts', fields: ['count'] },
    );
  const unbind = () =>
    edit(
      liveType === 'data'
        ? { op: 'deleteTile', tileId: 'counts' }
        : { op: 'unbindRange', start: 'A1' },
    );
  const visitorUrl = async () => {
    const { publicCode } = await send(
      `/workspaces/workspace-main/artifacts/${artifactId}/shares`,
      {
        accessType: 'public',
        target: { mode: 'latest' },
      },
      { 'idempotency-key': randomUUID() },
    );
    const path = liveType === 'data' ? 'slots/counts' : 'sheet-bindings';
    return `${origin}/api/v1/public/shares/by-selector/${publicCode}/live/${path}`;
  };
  const visitorRead = async () => {
    const url = await visitorUrl();
    return () => fetch(url, { signal: AbortSignal.timeout(10_000) });
  };
  return {
    artifactId,
    push,
    bind,
    unbind,
    visitorRead,
    visitorUrl,
    request,
    checkpoint: () => request(`${live}/checkpoint`, 'POST'),
  };
}

it.skipIf(postgres === undefined)(
  'keeps the chart payload current at freeze even if the chart is removed before sealing',
  async () => {
    await withShelf(async (origin, token) => {
      const { artifactId, push, bind, unbind, checkpoint, request } = await slotFixture(
        origin,
        token,
        'data',
        1,
      );
      await push(34);
      await bind();
      const sealed = await interleaveSlotRead(artifactId, checkpoint, async () => {
        await unbind();
        await push(991);
      });
      expect(sealed.ok, await sealed.clone().text()).toBe(true);
      const { revisionId } = await sealed.json();
      const entry = async (path: string) => {
        const response = await request(
          `/revisions/${revisionId}/tree/content?${new URLSearchParams({ path })}`,
        );
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      };
      const index = await entry('slots.json');
      expect(index).toMatchObject([{ slotName: 'counts', version: 1, path: 'slots/counts.json' }]);
      expect(await entry('slots/counts.json')).toEqual([{ count: 34 }]);
      expect((await request(`/live/artifacts/${artifactId}/slots/counts?version=1`)).status).toBe(
        400,
      );
    });
  },
  45_000,
);

it.skipIf(postgres === undefined).each(['data', 'sheet'] as const)(
  'selects %s slot values from the same snapshot as visitor membership',
  async (liveType) => {
    await withShelf(async (origin, token) => {
      const { artifactId, push, bind, unbind, visitorRead } = await slotFixture(
        origin,
        token,
        liveType,
        2,
      );
      await push(34);
      await bind();
      const read = await visitorRead();
      const response = await interleaveSlotRead(artifactId, read, async () => {
        await unbind();
        await push(991);
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject(
        liveType === 'data'
          ? { version: 1, rows: [{ count: 34 }] }
          : { cells: [[expect.any(String), { input: '34' }]] },
      );
      const next = await read();
      if (liveType === 'data') expect(next.status).toBe(404);
      else expect(await next.json()).toEqual({ cells: [], slots: [] });
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'prunes a skipped slot version after releasing the read lock without another write',
  async () => {
    await withShelf(
      async (origin, token, databaseUrl) => {
        const { artifactId, push, bind, checkpoint, visitorRead } = await slotFixture(
          origin,
          token,
          'data',
          1,
        );
        const padding = 'x'.repeat(270_000);
        await push(34, { padding });
        await bind();
        // Close the edit group so only the in-flight read can keep the working version.
        expect((await checkpoint()).ok).toBe(true);
        const read = await visitorRead();
        const storageRead = LocalContentStorage.prototype.read;
        const reached = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();
        const hook = vi
          .spyOn(LocalContentStorage.prototype, 'read')
          .mockImplementation(async function (this: LocalContentStorage, descriptor, options) {
            const rows = await storageRead.call(this, descriptor, options);
            if (options.signal === undefined || descriptor.byteCount < 270_000) return rows;
            return (async function* () {
              reached.resolve(undefined);
              await resume.promise;
              yield* rows;
            })();
          });
        const database = new Pool({ connectionString: databaseUrl });
        const versions = async () =>
          (
            await database.query(
              'select version::int from shelf_live_slot_versions where artifact_id = $1 order by version',
              [artifactId],
            )
          ).rows;
        const reading = read();
        try {
          await Promise.race([
            reached.promise,
            reading.then((response) => {
              if (!response.ok) throw new Error(`Slot request returned ${response.status}.`);
              return reached.promise;
            }),
          ]);
          await push(991);
          expect(await versions()).toEqual([{ version: 1 }, { version: 2 }]);
          resume.resolve(undefined);
          expect(await (await reading).json()).toMatchObject({
            version: 1,
            rows: [{ count: 34, padding }],
          });
          await vi.waitFor(async () => expect(await versions()).toEqual([{ version: 2 }]));
          await vi.waitFor(async () =>
            expect(
              (await database.query('select content_id from shelf_content_purge_queue')).rowCount,
            ).toBe(0),
          );
        } finally {
          resume.resolve(undefined);
          hook.mockRestore();
          await database.end();
        }
      },
      { retentionIntervalMs: 100 },
    );
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'serves only bound cell values from a pinned sheet and reserves the snapshot payload for members',
  async () => {
    await withShelf(async (origin, token) => {
      const { artifactId, push, bind, checkpoint, request } = await slotFixture(
        origin,
        token,
        'sheet',
        1,
      );
      await push(34, { label: 'Unbound column' }, [{ count: 771, label: 'Unbound row' }]);
      await bind();
      const sealed = await checkpoint();
      expect(sealed.ok, await sealed.clone().text()).toBe(true);
      const { revisionId } = await sealed.json();
      const { send } = member(origin, token);
      const { publicCode } = await send(
        `/workspaces/workspace-main/artifacts/${artifactId}/shares`,
        { accessType: 'public', target: { mode: 'pinned', revisionId } },
        { 'idempotency-key': randomUUID() },
      );
      await push(991);
      const publicTree = `${origin}/api/v1/public/links/${publicCode}/tree`;
      const memberTree = `/revisions/${revisionId}/tree`;
      const rawSlot = 'slots/counts.json';
      const stored = await request(`${memberTree}/content?path=content.json`);
      expect(await stored.json()).toMatchObject({ bindingValues: 'slots', cells: [] });
      for (const path of [rawSlot, 'slots.json']) {
        const query = new URLSearchParams({ path });
        for (const suffix of ['', '/preview'])
          expect((await fetch(`${publicTree}/content${suffix}?${query}`)).status).toBe(404);
      }
      const tree = await fetch(publicTree);
      expect(tree.ok).toBe(true);
      expect((await tree.json()).items.map((entry: { path: string }) => entry.path)).toEqual([
        'content.json',
      ]);
      const projection = await fetch(
        `${origin}/api/v1/public/shares/by-selector/${publicCode}/live/sheet`,
      );
      expect(projection.ok, await projection.clone().text()).toBe(true);
      const snapshot = await projection.json();
      expect(snapshot.cells).toEqual([{ row: 1, column: 1, input: '34' }]);
      expect(JSON.stringify(snapshot)).not.toMatch(/Unbound column|Unbound row/u);
      const raw = await request(`${memberTree}/content?${new URLSearchParams({ path: rawSlot })}`);
      expect(raw.ok, await raw.clone().text()).toBe(true);
      expect(await raw.json()).toEqual([
        { count: 34, label: 'Unbound column' },
        { count: 771, label: 'Unbound row' },
      ]);
    });
  },
  45_000,
);

it.skipIf(postgres === undefined).each(['json', 'csv', 'xlsx'] as const)(
  'projects the member sheet %s from one committed snapshot',
  async (format) => {
    await withShelf(async (origin, token) => {
      const { artifactId, push, bind, unbind, request } = await slotFixture(
        origin,
        token,
        'sheet',
        2,
      );
      await push(34);
      await bind();
      const read = () => request(`/live/artifacts/${artifactId}/content?format=${format}`);
      const response = await interleaveSlotRead(artifactId, read, async () => {
        await unbind();
        await push(991);
      });
      expect(response.ok, await response.clone().text()).toBe(true);
      const { content } = await response.json();
      if (format === 'csv') expect(content).toBe('34\r\n');
      else if (format === 'json')
        expect(content.cells).toEqual([{ column: 1, row: 1, input: '34', value: '34' }]);
      else {
        const cells = await evaluateSheet({
          kind: 'import',
          bytes: Buffer.from(content, 'base64'),
        });
        expect(cells).toMatchObject([{ column: 1, row: 1, input: '34' }]);
      }
    });
  },
  45_000,
);

function pausedSlotDownload(url: string, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolveResponse, reject) => {
    get(url, { signal, headers: { 'accept-encoding': 'identity' } }, (response) => {
      response.on('error', () => undefined);
      response.pause();
      response.socket.pause();
      resolveResponse(response);
    }).once('error', reject);
  });
}

it.skipIf(postgres === undefined)(
  'commits an edit while more slot downloads than pool connections wait for their clients',
  async () => {
    await withShelf(
      async (origin, token) => {
        const { push, bind, visitorUrl, checkpoint } = await slotFixture(origin, token, 'data', 1);
        const padding = 'x'.repeat(8 * 1024 * 1024);
        await push(34, { padding });
        const { committedSequence } = await bind();
        expect((await checkpoint()).ok).toBe(true);
        const url = await visitorUrl();
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
        try {
          const paused: IncomingMessage[] = [];
          // Each capture releases its database connection before the paused stream drains.
          for (let i = 0; i < 8; i++) paused.push(await pausedSlotDownload(url, signal));
          expect(paused.every((response) => response.statusCode === 200)).toBe(true);
          let editSequence: number | undefined;
          const edit = bind('Updated counts').then((result) => {
            editSequence = result.committedSequence;
            return result;
          });
          void edit.catch(() => undefined);
          await vi.waitFor(() => expect(editSequence).toBeGreaterThan(committedSequence), {
            timeout: 4_000,
          });
          await edit;
          const busy = await fetch(url, { signal });
          expect(busy.status).toBe(429);
          await busy.body?.cancel();
          await push(991);
          expect(paused.every((response) => !response.complete)).toBe(true);
          for (const stream of paused) {
            const chunks: Buffer[] = [];
            stream.socket.resume();
            for await (const chunk of stream) chunks.push(chunk as Buffer);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            expect(body.version).toBe(1);
            expect(body.rows).toEqual([{ count: 34, padding }]);
          }
          const next = await fetch(url, { signal });
          expect(await next.json()).toMatchObject({ version: 2, rows: [{ count: 991 }] });
        } finally {
          controller.abort();
        }
      },
      { maxConnections: 2 },
    );
  },
  45_000,
);

function docFixture(origin: string, token: string) {
  const { request, send } = member(origin, token);
  const create = () =>
    send('/live/artifacts', {
      liveType: 'doc',
      workspaceId: 'workspace-main',
      title: 'Revision fixture',
      description: 'Exercise the live document lifecycle',
    });
  const edit = (artifactId: string, operation: object) =>
    send(`/live/artifacts/${artifactId}/edits`, {
      liveType: 'doc',
      idempotencyKey: randomUUID(),
      operations: [operation],
    });
  const insert = (artifactId: string, text: string) =>
    edit(artifactId, {
      op: 'insertBlock',
      blockId: 'example',
      afterBlockId: null,
      block: { type: 'paragraph', content: [{ type: 'text', text }] },
    });
  const history = async (artifactId: string) => {
    const response = await request(`/artifacts/${artifactId}/revisions`);
    expect(response.ok, await response.clone().text()).toBe(true);
    return (await response.json()).items as { revisionId: string }[];
  };
  return { request, send, create, edit, insert, history };
}

async function boundSheet(origin: string, token: string, slotCount: number, bytesPerSlot: number) {
  const { send } = member(origin, token);
  const names = Array.from({ length: slotCount }, (_, index) => `counts-${index}`);
  const { artifactId } = await send('/live/artifacts', {
    liveType: 'sheet',
    workspaceId: 'workspace-main',
    title: 'Sheet with bound slots',
    description: 'Bound cell values use only a small part of each slot payload',
    slots: names.map((slotName) => ({ slotName, mode: 'replace', schema: { type: 'object' } })),
  });
  const live = `/live/artifacts/${artifactId}`;
  for (const [index, slot] of names.entries()) {
    await send(`${live}/slots/${slot}/versions`, {
      idempotencyKey: randomUUID(),
      rows: [{ count: index + 1, padding: 'x'.repeat(bytesPerSlot) }],
    });
  }
  await send(`${live}/edits`, {
    liveType: 'sheet',
    idempotencyKey: randomUUID(),
    operations: names.map((slot, index) => ({
      op: 'bindRange',
      slot,
      start: `A${index + 1}`,
      end: `A${index + 1}`,
      fields: ['count'],
    })),
  });
  const { revisionId } = await send(`${live}/checkpoint`);
  const share = async (target: object) => {
    const { publicCode } = await send(
      `/workspaces/workspace-main/artifacts/${artifactId}/shares`,
      { accessType: 'public', target },
      { 'idempotency-key': randomUUID() },
    );
    return `${origin}/api/v1/public/shares/by-selector/${publicCode}/live`;
  };
  return {
    live,
    working: `${await share({ mode: 'latest' })}/sheet-bindings`,
    sealed: `${await share({ mode: 'pinned', revisionId })}/sheet`,
  };
}

it.skipIf(postgres === undefined)(
  'keeps Yjs and board writes moving while sheet captures share the slot admission limit',
  async () => {
    await withShelf(async (origin, token) => {
      const { request, send, create } = docFixture(origin, token);
      const { artifactId: doc } = await create();
      const { artifactId: board } = await send('/live/artifacts', {
        liveType: 'board',
        workspaceId: 'workspace-main',
        title: 'Board under load',
        description: 'The board edit must commit while the storage reads are blocked',
      });
      const chart = await slotFixture(origin, token, 'data', 1);
      const sheet = await boundSheet(origin, token, 2, 2 * 1024 * 1024);
      const resume = Promise.withResolvers<undefined>();
      let blocked = 0;
      let rejected = 0;
      const read = LocalContentStorage.prototype.read;
      const hook = vi
        .spyOn(LocalContentStorage.prototype, 'read')
        .mockImplementation(async function (this: LocalContentStorage, content, options) {
          if (content.byteCount >= 2 * 1024 * 1024) {
            blocked++;
            await resume.promise;
          }
          return read.call(this, content, options);
        });
      const viewers = Array.from({ length: 12 }, async () => {
        const response = await fetch(sheet.working, { signal: AbortSignal.timeout(12_000) });
        if (response.status === 429) rejected++;
        return {
          status: response.status,
          retry: response.headers.get('retry-after'),
          body: await response.json(),
        };
      });
      const viewing = Promise.all(viewers);
      void viewing.catch(() => undefined);
      try {
        await vi.waitFor(() => expect(blocked === 10 || rejected + blocked === 12).toBe(true), {
          timeout: 4_000,
        });
        expect(blocked).toBeGreaterThan(0);
        const edit = (id: string, liveType: string, operation: object, deadline: number) =>
          request(
            `/live/artifacts/${id}/edits`,
            'POST',
            {
              liveType,
              operations: [operation],
              idempotencyKey: randomUUID(),
            },
            {},
            AbortSignal.timeout(deadline),
          );
        const [yjsCommit, boardCommit] = await Promise.all([
          edit(
            doc,
            'doc',
            {
              op: 'insertBlock',
              blockId: 'under-load',
              afterBlockId: null,
              block: { type: 'paragraph', content: [{ type: 'text', text: 'Saved under load' }] },
            },
            3_000,
          ),
          edit(
            board,
            'board',
            {
              op: 'createShapes',
              shapes: [{ shapeId: 'under-load', shape: { type: 'group', props: {} } }],
            },
            2_000,
          ),
        ]);
        for (const response of [yjsCommit, boardCommit]) {
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            committedProgress: 1,
            committedSequence: 1,
          });
        }
        for (const response of await Promise.all([
          request(`/live/artifacts/${chart.artifactId}/slots/counts`),
          request(`/live/artifacts/${doc}/export?format=docx`),
          request(`${sheet.live}/content?format=csv`),
          fetch(sheet.sealed),
        ])) {
          expect(response.status).toBe(429);
          expect(response.headers.get('retry-after')).toBe('1');
          expect(await response.json()).toMatchObject({ error: { retryable: true } });
        }
      } finally {
        resume.resolve(undefined);
        await viewing.catch(() => undefined);
        hook.mockRestore();
      }
      const results = await viewing;
      expect(results.map(({ status }) => status).sort()).toEqual([
        ...Array.from({ length: 5 }, () => 200),
        ...Array.from({ length: 7 }, () => 429),
      ]);
      for (const { status, retry, body } of results) {
        if (status === 200)
          expect(
            body.cells.map(([, cell]: [string, { input: string }]) => cell.input).sort(),
          ).toEqual(['1', '2']);
        else {
          expect(retry).toBe('1');
          expect(body).toMatchObject({ error: { retryable: true } });
        }
      }
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'projects small working and pinned sheet values from four 9 MiB slots',
  async () => {
    await withShelf(async (origin, token) => {
      const sheet = await boundSheet(origin, token, 4, 9 * 1024 * 1024);
      const { request } = member(origin, token);
      const [working, sealed, memberRead] = await Promise.all([
        fetch(sheet.working),
        fetch(sheet.sealed),
        request(`${sheet.live}/content?format=json`),
      ]);
      for (const response of [working, sealed, memberRead])
        expect(response.ok, await response.clone().text()).toBe(true);
      const expected = [1, 2, 3, 4].map((row) => ({ row, column: 1, input: String(row) }));
      const workingCells = (await working.json()).cells as [string, { input: string }][];
      expect(workingCells.map(([, cell]) => cell.input).sort()).toEqual(
        expected.map((cell) => cell.input),
      );
      const sealedCells = (await sealed.json()).cells as { row: number }[];
      expect(sealedCells.sort((a, b) => a.row - b.row)).toEqual(expected);
      const { cells } = (await memberRead.json()).content as { cells: { row: number }[] };
      expect(cells.sort((a, b) => a.row - b.row)).toEqual(
        expected.map((cell) => ({ ...cell, value: cell.input })),
      );
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'commits a board agent edit and checkpoints with a one-connection pool',
  async () => {
    await withShelf(
      async (origin, token) => {
        const { request, send } = member(origin, token);
        const { artifactId } = await send('/live/artifacts', {
          liveType: 'board',
          workspaceId: 'workspace-main',
          title: 'One connection board',
          description: 'Authorize and commit through the same transaction',
        });
        const path = `/live/artifacts/${artifactId}`;
        const response = await request(
          `${path}/edits`,
          'POST',
          {
            liveType: 'board',
            idempotencyKey: randomUUID(),
            operations: [
              {
                op: 'createShapes',
                shapes: [{ shapeId: 'one-connection', shape: { type: 'group', props: {} } }],
              },
            ],
          },
          {},
          AbortSignal.timeout(4_000),
        );
        expect(response.ok, await response.clone().text()).toBe(true);
        expect(await response.json()).toMatchObject({ committedSequence: 1, committedProgress: 1 });
        expect(await send(`${path}/checkpoint`)).toMatchObject({
          revisionId: expect.stringMatching(/^rev_/u),
        });
      },
      { maxConnections: 1 },
    );
  },
  30_000,
);

it.skipIf(postgres === undefined)(
  'captures edited and imported images through the API with one pool connection',
  async () => {
    await withShelf(
      async (origin, token) => {
        const { create, request, send, edit } = docFixture(origin, token);
        const image = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTlsAAAAASUVORK5CYII=',
          'base64',
        );
        const form = new FormData();
        form.set(
          'publisherMetadata',
          JSON.stringify({ title: 'Pixel', description: 'Source image' }),
        );
        form.set('file', new Blob([image], { type: 'image/png' }), 'pixel.png');
        const published = await fetch(`${origin}/api/v1/workspaces/workspace-main/artifacts`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
          body: form,
          signal: AbortSignal.timeout(4_000),
        });
        expect(published.ok, await published.clone().text()).toBe(true);
        const source = await published.json();
        const path = `/api/v1/revisions/${source.revisionId}/preview`;
        const { artifactId: doc } = await create();
        await edit(doc, {
          op: 'insertBlock',
          blockId: 'image',
          afterBlockId: null,
          block: { type: 'image', attrs: { src: `${origin}${path}`, alt: 'Edited image' } },
        });
        const live = `/live/artifacts/${doc}`;
        const slot = `${live}/slots/append`;
        const declared = await request(slot, 'PUT', {
          mode: 'append',
          retainVersions: 1,
          schema: { type: 'object' },
        });
        expect(declared.ok, await declared.clone().text()).toBe(true);
        const append = (rows: object[]) =>
          send(`${slot}/versions`, { idempotencyKey: randomUUID(), rows });
        await append([{ count: 1, padding: 'x'.repeat(128 * 1024) }]);
        expect(await append([{ count: 2 }])).toMatchObject({ version: 2, rowCount: 2 });
        const { revisionId: docRevision } = await send(`${live}/checkpoint`);
        const input = {
          liveType: 'slides',
          workspaceId: 'workspace-main',
          title: 'Imported image',
          description: 'Copy the source before producing the initial seal',
          idempotencyKey: randomUUID(),
          importContent: { format: 'markdown', content: `![Imported image](${path})` },
        };
        const { artifactId: slides } = await send('/live/artifacts', input);
        const { latestRevision } = await (await request(`/artifacts/${slides}`)).json();
        expect((await request(`/artifacts/${source.artifactId}`, 'DELETE')).ok).toBe(true);
        expect(await send('/live/artifacts', input)).toMatchObject({ artifactId: slides });
        for (const revision of [docRevision, latestRevision.revisionId]) {
          const tree = `/revisions/${revision}/tree`;
          const { items } = await (await request(tree)).json();
          const files = items.filter(({ path: entry }: { path: string }) =>
            entry.startsWith('assets/'),
          );
          expect(files).toHaveLength(1);
          const owned = await request(
            `${tree}/content?${new URLSearchParams({ path: files[0].path })}`,
          );
          expect(owned.status).toBe(200);
          expect(Buffer.from(await owned.arrayBuffer())).toEqual(image);
        }
      },
      { maxConnections: 1 },
    );
  },
  45_000,
);

it.skipIf(postgres === undefined).each(['insertBlock', 'replaceBlock'] as const)(
  'captures a folder image during %s and removes its source from new visitor sessions after delete',
  async (op) => {
    await withShelf(async (origin, token) => {
      const { create, request, send, edit, insert } = docFixture(origin, token);
      const filename = 'private-folder-image.png';
      const pixels = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTlsAAAAASUVORK5CYII=',
        'base64',
      );
      const form = new FormData();
      form.set(
        'manifest',
        JSON.stringify({
          version: 'shelf-folder-manifest/v1',
          rootName: 'Source files',
          entries: [{ path: filename, kind: 'file', mediaType: 'image/png' }],
        }),
      );
      form.set('file', new Blob([pixels], { type: 'image/png' }), filename);
      const published = await fetch(`${origin}/api/v1/workspaces/workspace-main/folders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
        body: form,
      });
      expect(published.ok, await published.clone().text()).toBe(true);
      const { revisionId } = await published.json();
      const src = `/api/v1/revisions/${revisionId}/tree/content?path=${filename}`;
      const { artifactId } = await create();
      const live = `/live/artifacts/${artifactId}`;
      if (op === 'replaceBlock') await insert(artifactId, 'Replace this');
      await edit(artifactId, {
        op,
        blockId: 'example',
        ...(op === 'insertBlock' ? { afterBlockId: null } : {}),
        block: { type: 'image', attrs: { src, alt: 'Folder photo' } },
      });
      const checkpoint = await send(`${live}/checkpoint`);
      const tree = `/revisions/${checkpoint.revisionId}/tree`;
      const { items } = await (await request(tree)).json();
      const assets = items.filter(({ path }: { path: string }) => path.startsWith('assets/'));
      expect(assets).toHaveLength(1);
      const { path } = assets[0];
      const bytes = await request(`${tree}/content?${new URLSearchParams({ path })}`);
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(pixels);
      const { publicCode } = await send(
        `/workspaces/workspace-main/artifacts/${artifactId}/shares`,
        { accessType: 'public', target: { mode: 'latest' } },
        { 'idempotency-key': randomUUID() },
      );
      async function visitor() {
        const minted = await fetch(
          `${origin}/api/v1/public/shares/by-selector/${publicCode}/live/tickets`,
          {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ engine: 'yjs', permission: 'view' }),
          },
        );
        expect(minted.ok, await minted.clone().text()).toBe(true);
        const { ticket } = await minted.json();
        return livePeer(origin, artifactId, ticket);
      }
      const before = await visitor();
      try {
        await before.ready();
        expect(before.document.getXmlFragment(liveDocField).length).toBe(1);
        expect(liveImageAssets(before.document).size).toBe(1);
      } finally {
        before.close();
      }
      await edit(artifactId, { op: 'deleteBlock', blockId: 'example' });
      const after = await visitor();
      try {
        await after.ready();
        expect(after.document.getXmlFragment(liveDocField).length).toBe(0);
        const replay = Buffer.from(Y.encodeStateAsUpdate(after.document)).toString();
        expect(replay).not.toContain(src);
        expect(replay).not.toContain(filename);
        expect(liveImageAssets(after.document).size).toBe(0);
      } finally {
        after.close();
      }
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'captures an authorized image uploaded to a board',
  async () => {
    await withShelf(async (origin, token) => {
      const { create, edit, request, send } = docFixture(origin, token);
      const { artifactId: board } = await send('/live/artifacts', {
        workspaceId: 'workspace-main',
        liveType: 'board',
        title: 'Image board',
        description: 'Source asset',
      });
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTlsAAAAASUVORK5CYII=',
        'base64',
      );
      const form = new FormData();
      form.set('file', new Blob([png], { type: 'image/png' }), 'board.png');
      const uploaded = await fetch(`${origin}/api/v1/live/${board}/assets`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      expect(uploaded.ok, await uploaded.clone().text()).toBe(true);
      const { src } = await uploaded.json();
      const { artifactId } = await create();
      await edit(artifactId, {
        op: 'insertBlock',
        blockId: 'image',
        afterBlockId: null,
        block: { type: 'image', attrs: { src, alt: 'Board photo' } },
      });
      const live = `/live/artifacts/${artifactId}`;
      const { revisionId } = await send(`${live}/checkpoint`);
      const tree = `/revisions/${revisionId}/tree/content?`;
      const content = await request(`${tree}${new URLSearchParams({ path: 'content.json' })}`);
      const projection = await content.json();
      const name = new URL(src, origin).pathname.split('/').at(-1);
      expect(projection.content[0].attrs.src).toBe(`/api/v1/live/${artifactId}/assets/${name}`);
      const owned = await request(`${tree}${new URLSearchParams({ path: `assets/${name}` })}`);
      expect(Buffer.from(await owned.arrayBuffer())).toEqual(png);
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'commits an unreadable browser image as a placeholder and accepts later edits',
  async () => {
    await withShelf(async (origin, token) => {
      const { create } = docFixture(origin, token);
      const { artifactId } = await create();
      const login = await fetch(`${origin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'owner@example.test', password: ownerPassword }),
      });
      expect(login.ok, await login.clone().text()).toBe(true);
      const cookie = login.headers
        .getSetCookie()
        .map((entry) => entry.split(';')[0])
        .join('; ');
      const minted = await fetch(`${origin}/api/v1/live/tickets`, {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ artifactId, engine: 'yjs', permission: 'edit' }),
      });
      expect(minted.ok, await minted.clone().text()).toBe(true);
      const { ticket } = await minted.json();
      const writer = livePeer(origin, artifactId, ticket);
      try {
        await writer.ready();
        const image = new Y.XmlElement('image');
        image.setAttribute('alt', 'Missing photo');
        image.setAttribute('src', `/api/v1/revisions/rev_${'0'.repeat(22)}/preview`);
        writer.document.getXmlFragment(liveDocField).push([image]);
        await vi.waitFor(() => {
          expect(writer.saved).toContain('saved: 1');
          expect(image.getAttribute('src')).toBeUndefined();
        });
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('Continued editing')]);
        writer.document.getXmlFragment(liveDocField).push([paragraph]);
        await vi.waitFor(() => expect(writer.saved).toContain('saved: 2'));
      } finally {
        writer.close();
      }
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'limits append reads alongside viewers and leaves a connection for an unrelated edit',
  async () => {
    await withShelf(
      async (origin, token) => {
        const { request, send, create, insert } = docFixture(origin, token);
        const { artifactId: doc } = await create();
        const { artifactId } = await send('/live/artifacts', {
          liveType: 'data',
          workspaceId: 'workspace-main',
          title: 'Append capture pressure',
          description: 'An append shares the capture limit with readers',
          slots: [
            {
              slotName: 'counts',
              mode: 'append',
              retainVersions: 1,
              schema: { type: 'object', properties: { count: { type: 'integer' } } },
            },
          ],
        });
        const live = `/live/artifacts/${artifactId}`;
        await send(`${live}/slots/counts/versions`, {
          idempotencyKey: randomUUID(),
          rows: [{ count: 1, padding: 'x'.repeat(2 * 1024 * 1024) }],
        });
        await send(`${live}/edits`, {
          liveType: 'data',
          idempotencyKey: randomUUID(),
          operations: [
            {
              op: 'upsertTile',
              tileId: 'counts',
              tile: {
                type: 'chart',
                title: 'Counts',
                slot: 'counts',
                spec: { mark: 'bar', encoding: { y: { field: 'count', type: 'quantitative' } } },
              },
            },
          ],
        });
        const { publicCode } = await send(
          `/workspaces/workspace-main/artifacts/${artifactId}/shares`,
          { accessType: 'public', target: { mode: 'latest' } },
          { 'idempotency-key': randomUUID() },
        );
        const entered = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();
        const read = LocalContentStorage.prototype.read;
        const hook = vi
          .spyOn(LocalContentStorage.prototype, 'read')
          .mockImplementation(async function (this: LocalContentStorage, content, options) {
            if (content.byteCount >= 2 * 1024 * 1024) {
              entered.resolve(undefined);
              await resume.promise;
            }
            return read.call(this, content, options);
          });
        const append = (count: number) =>
          request(
            `${live}/slots/counts/versions`,
            'POST',
            {
              idempotencyKey: randomUUID(),
              rows: [{ count }],
            },
            {},
            AbortSignal.timeout(8_000),
          );
        const first = append(2);
        try {
          await Promise.race([
            entered.promise,
            first.then((response) => {
              throw new Error(`Append finished before capture (${response.status}).`);
            }),
          ]);
          const viewer = `${origin}/api/v1/public/shares/by-selector/${publicCode}/live/slots/counts`;
          const responses = await Promise.all([
            append(3),
            fetch(viewer, { signal: AbortSignal.timeout(3_000) }),
          ]);
          for (const response of responses) {
            expect(response.status).toBe(429);
            expect(response.headers.get('retry-after')).toBe('1');
            expect(await response.json()).toMatchObject({
              error: { code: 'SERVICE_UNAVAILABLE', retryable: true },
            });
          }
          let committed = false;
          const edit = insert(doc, 'Committed while append capture waited').then((result) => {
            committed = true;
            return result;
          });
          void edit.catch(() => undefined);
          await vi.waitFor(() => expect(committed).toBe(true), { timeout: 3_000 });
        } finally {
          resume.resolve(undefined);
          await first.catch(() => undefined);
          hook.mockRestore();
        }
        expect((await first).ok).toBe(true);
        expect((await append(3)).ok).toBe(true);
        const rows = (await (await request(`${live}/slots/counts`)).json()).rows;
        expect(rows.map((row: { count: number }) => row.count)).toEqual([1, 2, 3]);
      },
      { maxConnections: 2 },
    );
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'deduplicates a Yjs insert and delete with unchanged visible content',
  async () => {
    await withShelf(async (origin, token) => {
      const { create, edit, insert, send, history } = docFixture(origin, token);
      const { artifactId } = await create();
      const initial = await history(artifactId);
      await insert(artifactId, 'Temporary paragraph');
      await edit(artifactId, { op: 'deleteBlock', blockId: 'example' });
      await send(`/live/artifacts/${artifactId}/checkpoint`);
      expect(await history(artifactId)).toEqual(initial);
      await insert(artifactId, 'Permanent paragraph');
      await send(`/live/artifacts/${artifactId}/checkpoint`);
      expect(await history(artifactId)).toHaveLength(2);
    });
  },
  45_000,
);

it.skipIf(postgres === undefined).each([false, true])(
  'keeps pending live edits in history after Trash and recovery (seal failure: %s)',
  async (failSeal) => {
    await withShelf(async (origin, token) => {
      const { create, insert, request, send, history } = docFixture(origin, token);
      const { artifactId } = await create();
      await insert(artifactId, 'Saved before Trash');
      expect(await history(artifactId)).toHaveLength(1);
      const stage = vi.spyOn(LocalContentStorage.prototype, 'stage');
      if (failSeal) stage.mockRejectedValueOnce(new Error('Storage failed during Trash.'));
      let sealAttempts: number;
      try {
        const deleted = await request(`/artifacts/${artifactId}`, 'DELETE');
        expect(deleted.ok, await deleted.clone().text()).toBe(true);
        sealAttempts = stage.mock.calls.length;
      } finally {
        stage.mockRestore();
      }
      await send(`/artifacts/${artifactId}/recovery`, undefined, {
        'idempotency-key': randomUUID(),
      });
      const revisions = await history(artifactId);
      expect(revisions).toHaveLength(2);
      const snapshot = await request(
        `/revisions/${revisions[0]?.revisionId}/tree/content?path=content.json`,
      );
      expect(snapshot.ok, await snapshot.clone().text()).toBe(true);
      expect(await snapshot.text()).toContain('Saved before Trash');
      expect(sealAttempts).toBeGreaterThan(0);
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'blocks both human restore routes while locked and allows an authorized agent to restore',
  async () => {
    await withShelf(async (origin, token) => {
      const { create, send, history } = docFixture(origin, token);
      const { artifactId } = await create();
      const initial = await history(artifactId);
      const sourceRevisionId = initial[0]?.revisionId;
      const live = `/live/artifacts/${artifactId}`;
      await send(`${live}/edit-mode`, { editMode: 'locked' });
      const login = await fetch(`${origin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'owner@example.test', password: ownerPassword }),
      });
      expect(login.ok, await login.clone().text()).toBe(true);
      const cookie = login.headers
        .getSetCookie()
        .map((entry) => entry.split(';')[0])
        .join('; ');
      for (const [path, body] of [
        [`${live}/restore`, { revisionId: sourceRevisionId, idempotencyKey: randomUUID() }],
        [`/workspaces/workspace-main/artifacts/${artifactId}/restores`, { sourceRevisionId }],
      ] as const) {
        const result = await fetch(`${origin}/api/v1${path}`, {
          method: 'POST',
          headers: {
            cookie,
            origin,
            'content-type': 'application/json',
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify(body),
        });
        expect(await result.json()).toMatchObject({ error: { code: 'LIVE_ARTIFACT_LOCKED' } });
      }
      expect(await history(artifactId)).toEqual(initial);
      expect(
        await send(`${live}/restore`, {
          revisionId: sourceRevisionId,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ epoch: 2 });
    });
  },
  45_000,
);

it.skipIf(postgres === undefined).each(['live', 'workspace'] as const)(
  'keeps the %s restore route from changing the epoch after a disconnect during authentication',
  async (route) => {
    const closed = Promise.withResolvers<undefined>();
    await withShelf(
      async (origin, token) => {
        const { create, request, send, history } = docFixture(origin, token);
        const { artifactId } = await create();
        const initial = await history(artifactId);
        const sourceRevisionId = initial[0]?.revisionId;
        const live = `/live/artifacts/${artifactId}`;
        const path =
          route === 'live'
            ? `${live}/restore`
            : `/workspaces/workspace-main/artifacts/${artifactId}/restores`;
        const body =
          route === 'live'
            ? { revisionId: sourceRevisionId, idempotencyKey: randomUUID() }
            : { sourceRevisionId };
        const paused = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();
        const authenticate = PostgresAuthRepository.prototype.authenticateCredential;
        const hook = vi
          .spyOn(PostgresAuthRepository.prototype, 'authenticateCredential')
          .mockImplementationOnce(async function (this: PostgresAuthRepository, input) {
            paused.resolve(undefined);
            await resume.promise;
            return authenticate.call(this, input);
          });
        const controller = new AbortController();
        const handlerEnded = Promise.withResolvers<undefined>();
        const completion = channel('tracing:fastify.request.handler:asyncEnd');
        const observeRestore = (message: unknown) => {
          const { request: tracedRequest } = message as {
            request: { headers: IncomingMessage['headers'] };
          };
          if (tracedRequest.headers['x-test-disconnect'] === 'true')
            handlerEnded.resolve(undefined);
        };
        completion.subscribe(observeRestore);
        const response = request(
          path,
          'POST',
          body,
          {
            'idempotency-key': randomUUID(),
            'x-test-disconnect': 'true',
          },
          controller.signal,
        );
        void response.catch(() => undefined);
        try {
          await paused.promise;
          controller.abort();
          await expect(response).rejects.toMatchObject({ name: 'AbortError' });
          await closed.promise;
          resume.resolve(undefined);
          await handlerEnded.promise;
          expect(await (await request(`${live}/settings`)).json()).toMatchObject({ epoch: 1 });
          expect(await history(artifactId)).toEqual(initial);
        } finally {
          resume.resolve(undefined);
          controller.abort();
          completion.unsubscribe(observeRestore);
          hook.mockRestore();
        }
        await send(path, body, { 'idempotency-key': randomUUID() });
        expect(await (await request(`${live}/settings`)).json()).toMatchObject({ epoch: 2 });
      },
      {
        beforeStart(app) {
          app.server.prependListener('request', (request, response) => {
            if (request.headers['x-test-disconnect'] !== 'true') return;
            response.once('close', () => closed.resolve(undefined));
          });
        },
      },
    );
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'rejects new writes over the global row cap and leaves oversized legacy versions readable',
  async () => {
    await withShelf(async (origin, token, databaseUrl) => {
      const { request, send } = member(origin, token);
      const { artifactId } = await send('/live/artifacts', {
        workspaceId: 'workspace-main',
        liveType: 'data',
        title: 'Legacy row caps',
        description: 'Existing declarations predate the new row cap',
        slots: ['append', 'replace'].map((mode) => ({
          slotName: mode,
          mode,
          schema: { type: 'object' },
        })),
      });
      const db = new Pool({ connectionString: databaseUrl });
      try {
        await db.query('update shelf_live_slots set row_cap = 200000 where artifact_id = $1', [
          artifactId,
        ]);
        await db.query(
          `
          insert into shelf_live_slot_versions
            (artifact_id, slot_name, version, actor_id, idempotency_key, request_hash, row_count, inline_rows)
          select $1, 'append', 1, 'legacy-actor', 'legacy-push', 'legacy-hash', 100001, jsonb_agg('{}'::jsonb)
          from generate_series(1, 100001)
        `,
          [artifactId],
        );
      } finally {
        await db.end();
      }
      const slots = `/live/artifacts/${artifactId}/slots`;
      const existing = await request(`${slots}/append?version=1`);
      expect(existing.status).toBe(200);
      expect((await existing.json()).rows).toHaveLength(100_001);
      for (const [mode, rows] of [
        ['append', [{}]],
        ['replace', Array.from({ length: 100_001 }, () => ({}))],
      ] as const) {
        const response = await request(`${slots}/${mode}/versions`, 'POST', {
          rows,
          idempotencyKey: randomUUID(),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      }
      const stillCurrent = await request(`${slots}/append`);
      expect(await stillCurrent.json()).toMatchObject({ version: 1 });
    });
  },
  45_000,
);

it.skipIf(postgres === undefined)(
  'exports current chart rows to DOCX and keeps sealed rows after slot history evicts them',
  async () => {
    await withShelf(async (origin, token) => {
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      async function send(path: string, data: unknown) {
        const response = await fetch(`${origin}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(data),
        });
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      }
      const { artifactId } = await send('/api/v1/live/artifacts', {
        liveType: 'doc',
        workspaceId: 'workspace-main',
        title: 'Doc chart sealing',
        description: 'Document chart with one retained slot version',
        slots: [
          {
            slotName: 'counts',
            mode: 'replace',
            retainVersions: 1,
            schema: { type: 'object', properties: { total: { type: 'integer' } } },
          },
        ],
      });
      const live = `/api/v1/live/artifacts/${artifactId}`;
      const push = (total: number) =>
        send(`${live}/slots/counts/versions`, {
          idempotencyKey: randomUUID(),
          rows: [{ total }],
        });
      await push(34);
      await send(`${live}/edits`, {
        liveType: 'doc',
        idempotencyKey: randomUUID(),
        operations: [
          {
            op: 'insertBlock',
            blockId: 'chart',
            afterBlockId: null,
            block: {
              type: 'chart',
              attrs: {
                slot: 'counts',
                spec: {
                  title: 'Current counts',
                  mark: 'bar',
                  encoding: { y: { field: 'total', type: 'quantitative' } },
                },
              },
            },
          },
        ],
      });
      const checkpoint = await fetch(`${origin}${live}/checkpoint`, {
        method: 'POST',
        headers: { authorization: headers.authorization },
      });
      expect(checkpoint.ok, await checkpoint.clone().text()).toBe(true);
      const current = await fetch(`${origin}/api/v1/artifacts/${artifactId}`, { headers });
      expect(current.ok).toBe(true);
      const {
        latestRevision: { revisionId },
      } = await current.json();
      await push(88);
      const evicted = await fetch(`${origin}${live}/slots/counts?version=1`, { headers });
      expect(evicted.status).toBe(400);
      const working = await fetch(`${origin}${live}/slots/counts`, { headers });
      expect(working.ok).toBe(true);
      expect(await working.json()).toMatchObject({ version: 2, rows: [{ total: 88 }] });
      const exportDir = await mkdtemp(join(tmpdir(), 'shelf-chart-docx-'));
      try {
        const output = join(exportDir, 'chart.docx');
        await exec(
          process.execPath,
          [
            'apps/cli/dist/index.js',
            'live',
            'export',
            '--artifact',
            artifactId,
            '--format',
            'docx',
            '--output',
            output,
            '--url',
            origin,
            '--allow-insecure-loopback',
          ],
          { cwd, env: { ...process.env, SHELF_TOKEN: token } },
        );
        const { stdout } = await exec('unzip', ['-p', output, 'word/document.xml']);
        expect(stdout).toMatch(
          /<w:t[^>]*>Current counts<\/w:t>.*<w:tbl>.*>total<.*>88<.*<\/w:tbl>/su,
        );
        expect(stdout).not.toContain('>34<');
      } finally {
        await rm(exportDir, { recursive: true, force: true });
      }
      async function entry(path: string) {
        const query = new URLSearchParams({ path });
        const response = await fetch(
          `${origin}/api/v1/revisions/${revisionId}/tree/content?${query}`,
          { headers },
        );
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      }
      const index = await entry('slots.json');
      expect(index).toEqual([expect.objectContaining({ slotName: 'counts', version: 1 })]);
      expect(await entry(index[0].path)).toEqual([{ total: 34 }]);
    });
  },
  60_000,
);

it.skipIf(postgres === undefined || !browserEnabled)(
  'renders sealed live revisions in Chromium and WebKit',
  async () => {
    await withShelf(async (origin, token) => {
      const playwright = spawn(
        'pnpm',
        ['exec', 'playwright', 'test', '--config', 'src/live/testing/sealed-views.config.ts'],
        {
          cwd: join(cwd, 'apps/web'),
          env: {
            ...process.env,
            SHELF_SEALED_VIEWS_ORIGIN: origin,
            SHELF_TOKEN: token,
            SHELF_TEST_OWNER_PASSWORD: ownerPassword,
          },
          stdio: 'inherit',
          timeout: 180_000,
        },
      );
      const [code] = await once(playwright, 'exit');
      expect(code).toBe(0);
    });
  },
  210_000,
);
