import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Browser, chromium, expect as expectBrowser } from '@playwright/test';
import type { LiveBoardOperation } from '@shelf/contracts';
import type { DashboardAccessService } from '@shelf/auth';
import {
  createLiveGroupingService,
  createLiveRestoreService,
  createLiveSealer,
  type StoredShare,
} from '@shelf/core';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '@shelf/postgres';
import { LocalContentStorage } from '@shelf/storage';
import { InMemorySyncStorage } from '@tldraw/sync-core';
import {
  createUserId,
  defaultShapeSchemas,
  isShape,
  InstancePresenceRecordType,
  PageRecordType,
  toRichText,
  type TLRecord,
  UserRecordType,
} from '@tldraw/tlschema';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { createShelfApp } from '../src/app.js';
import { MemoryRevisionRepository } from '../src/adapters/memory-revision-repository.js';
import { MemoryShareRepository } from '../src/adapters/memory-share-repository.js';
import { createBoardContentAdapter } from '../src/live/content/board.js';
import { createLiveEngineRegistry } from '../src/live/engines.js';
import {
  boardSnapshotSource,
  createBoardEngine,
  emptyBoardSnapshot,
} from '../src/live/engines/tldraw/index.js';
import {
  boardAgentSteps,
  planBoardAgentSteps,
  stageBoardAgentBatch,
} from '../src/live/engines/tldraw/agent-steps.js';
import { boardSchema, decodeBoardSnapshot } from '../src/live/engines/tldraw/snapshot.js';
import { stageOperations, validateOperations } from '../src/live/engines/tldraw/operations.js';
import { checkBoardCrashRecovery } from './fixtures/board-crash-check.js';
import { connectHeadlessBoardPeer } from './fixtures/board-headless-peer.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const describePostgres = adminUrl === undefined ? describe.skip : describe;
const artifactId = 'art_0123456789abcdefghijkl';
async function availablePort(): Promise<number> {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  await new Promise<void>((resolve) => {
    listener.close(() => resolve());
  });
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback port.');
  return address.port;
}
const page = PageRecordType.create({
  id: PageRecordType.createId('page2'),
  name: 'Second page',
  index: 'a2' as never,
});

function testBoard() {
  const storage = new InMemorySyncStorage<TLRecord>({
    snapshot: decodeBoardSnapshot(emptyBoardSnapshot()),
  });
  return {
    edit(...operations: LiveBoardOperation[]) {
      storage.transaction((tx) => stageOperations(tx, operations));
    },
    shapes: () =>
      storage
        .getSnapshot()
        .documents.map(({ state }) => state)
        .filter(isShape),
  };
}

it('creates every built-in shape with schema-valid defaults and no caller props', () => {
  const board = testBoard();
  const types = Object.keys(defaultShapeSchemas);
  board.edit({
    op: 'createShapes',
    shapes: types.map((type) => ({ shapeId: type, shape: { type } })),
  });
  const shapes = board.shapes();
  expect(shapes.map(({ type }) => type).toSorted()).toEqual(types.toSorted());
  for (const shape of shapes) expect(boardSchema.types.shape.validate(shape)).toEqual(shape);
});

it('creates and edits board labels with plain text and merges partial props', () => {
  const board = testBoard();
  board.edit({
    op: 'createShapes',
    shapes: [
      { shapeId: 'geo', shape: { type: 'geo', props: { w: 220, h: 120, text: 'Review' } } },
      { shapeId: 'note', shape: { type: 'note', props: { text: 'Next step' } } },
      { shapeId: 'text', shape: { type: 'text', props: { text: 'Agenda' } } },
      { shapeId: 'arrow', shape: { type: 'arrow', props: { end: { x: 40, y: 60 } } } },
    ],
  });
  expect(board.shapes()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'shape:geo',
        props: expect.objectContaining({
          geo: 'rectangle',
          w: 220,
          h: 120,
          richText: toRichText('Review'),
        }),
      }),
      expect.objectContaining({
        id: 'shape:note',
        props: expect.objectContaining({ scale: 1, richText: toRichText('Next step') }),
      }),
      expect.objectContaining({
        id: 'shape:text',
        props: expect.objectContaining({ autoSize: true, richText: toRichText('Agenda') }),
      }),
    ]),
  );
  board.edit({
    op: 'updateShapes',
    shapes: [
      { shapeId: 'geo', shape: { props: { color: 'orange' } } },
      { shapeId: 'note', shape: { props: { text: 'Done' } } },
      { shapeId: 'arrow', shape: { props: { end: { x: 80 } } } },
    ],
  });
  const byId = new Map(board.shapes().map((shape) => [shape.id as string, shape]));
  expect(byId.get('shape:geo')?.props).toMatchObject({
    w: 220,
    h: 120,
    color: 'orange',
    richText: toRichText('Review'),
  });
  expect(byId.get('shape:note')?.props).toMatchObject({ richText: toRichText('Done') });
  expect(byId.get('shape:arrow')?.props).toMatchObject({ end: { x: 80, y: 60 } });
});

it('reports a board validation path and rejects conflicting rich text on create or update', () => {
  const board = testBoard();
  const input = (props: Record<string, unknown>) => ({
    shapeId: 'geo',
    shape: { type: 'geo', props },
  });
  expect(() => board.edit({ op: 'createShapes', shapes: [input({ w: 'wide' })] })).toThrow(
    expect.objectContaining({
      code: 'INVALID_REQUEST',
      details: [{ field: 'props.w', reason: expect.stringContaining('number') }],
    }),
  );
  const ambiguous = input({ text: 'Plain text', richText: toRichText('Rich text') });
  expect(() => board.edit({ op: 'createShapes', shapes: [ambiguous] })).toThrow(
    expect.objectContaining({
      code: 'INVALID_REQUEST',
      details: [{ field: 'props.text', reason: 'Use either text or richText.' }],
    }),
  );
  board.edit({ op: 'createShapes', shapes: [input({})] });
  expect(() => board.edit({ op: 'updateShapes', shapes: [ambiguous] })).toThrow(
    expect.objectContaining({
      code: 'INVALID_REQUEST',
      details: [{ field: 'props.text', reason: 'Use either text or richText.' }],
    }),
  );
});

it('scans siblings once when planning and staging a 500-shape agent edit', () => {
  const snapshot = decodeBoardSnapshot(emptyBoardSnapshot());
  const storage = new InMemorySyncStorage<TLRecord>({ snapshot });
  const transactionPrototype = storage.transaction((tx) => Object.getPrototypeOf(tx)).result;
  const scans = vi.spyOn(transactionPrototype, 'values');
  const steps = boardAgentSteps([
    {
      op: 'createShapes',
      shapes: Array.from({ length: 500 }, (_, index) => ({
        shapeId: `shape-${index}`,
        shape: { type: 'group', props: {} },
      })),
    },
  ]);
  try {
    const plan = planBoardAgentSteps(snapshot, steps);
    expect(scans).toHaveBeenCalledTimes(1);
    stageBoardAgentBatch(storage, steps, plan);
    expect(scans).toHaveBeenCalledTimes(2);
  } finally {
    scans.mockRestore();
  }
  const shapes = storage
    .getSnapshot()
    .documents.map(({ state }) => state)
    .filter(
      (record): record is Extract<TLRecord, { typeName: 'shape' }> => record.typeName === 'shape',
    );
  expect(shapes).toHaveLength(500);
  const indexById = new Map(shapes.map((shape) => [shape.id, shape.index]));
  const indexes = Array.from({ length: 500 }, (_, index) => indexById.get(`shape:shape-${index}`));
  expect(indexes).toEqual(indexes.toSorted());
  expect(new Set(indexes).size).toBe(500);
});

it('appends reparented shapes without overwriting explicit indexes', () => {
  const snapshot = decodeBoardSnapshot(emptyBoardSnapshot());
  const storage = new InMemorySyncStorage<TLRecord>({ snapshot });
  const steps = boardAgentSteps([
    {
      op: 'createShapes',
      shapes: [
        { shapeId: 'parent', shape: { type: 'group', props: {} } },
        {
          shapeId: 'sibling',
          shape: { type: 'group', props: {}, parentId: 'shape:parent', index: 'a1' },
        },
        { shapeId: 'moved', shape: { type: 'group', props: {}, index: 'a1' } },
        { shapeId: 'explicit', shape: { type: 'group', props: {} } },
      ],
    },
    {
      op: 'updateShapes',
      shapes: [
        { shapeId: 'moved', shape: { parentId: 'shape:parent' } },
        { shapeId: 'explicit', shape: { parentId: 'shape:parent', index: 'a4' } },
        { shapeId: 'moved', shape: { parentId: 'shape:parent', x: 10 } },
      ],
    },
  ]);
  stageBoardAgentBatch(storage, steps, planBoardAgentSteps(snapshot, steps));
  const shapes = storage.transaction((tx) => [
    tx.get('shape:sibling'),
    tx.get('shape:moved'),
    tx.get('shape:explicit'),
  ]).result;
  expect(shapes).toMatchObject([
    { parentId: 'shape:parent', index: 'a1' },
    { parentId: 'shape:parent', index: 'a2', x: 10 },
    { parentId: 'shape:parent', index: 'a4' },
  ]);
});

it('indexes children and bindings once per transaction for a multi-target agent delete', () => {
  const snapshot = decodeBoardSnapshot(emptyBoardSnapshot());
  const storage = new InMemorySyncStorage<TLRecord>({ snapshot });
  const parents = Array.from({ length: 100 }, (_, index) => `parent-${index}`);
  const create = boardAgentSteps([
    {
      op: 'createShapes',
      shapes: [...parents, 'keep', 'moved'].map((shapeId) => ({
        shapeId,
        shape: { type: 'group', props: {} },
      })),
    },
    {
      op: 'createShapes',
      shapes: [
        { shapeId: 'child', shape: { type: 'group', props: {}, parentId: 'shape:parent-0' } },
      ],
    },
    { op: 'connect', connectorId: 'arrow', fromShapeId: 'child', toShapeId: 'keep' },
  ]);
  stageBoardAgentBatch(storage, create, planBoardAgentSteps(snapshot, create));

  const steps = boardAgentSteps([
    { op: 'deleteShapes', shapeIds: ['parent-99'] },
    {
      op: 'updateShapes',
      shapes: [{ shapeId: 'moved', shape: { parentId: 'shape:parent-0' } }],
    },
    { op: 'deleteShapes', shapeIds: [...parents.slice(0, -1), 'child'] },
  ]);
  const transactionPrototype = storage.transaction((tx) => Object.getPrototypeOf(tx)).result;
  const scans = vi.spyOn(transactionPrototype, 'values');
  try {
    const plan = planBoardAgentSteps(storage.getSnapshot(), steps);
    expect(scans).toHaveBeenCalledTimes(1);
    stageBoardAgentBatch(storage, steps, plan);
    expect(scans).toHaveBeenCalledTimes(2);
  } finally {
    scans.mockRestore();
  }
  const records = storage.getSnapshot().documents.map(({ state }) => state);
  expect(
    records
      .filter((record) => record.typeName === 'shape')
      .map(({ id }) => id)
      .sort(),
  ).toEqual(['shape:arrow', 'shape:keep']);
  expect(records.filter((record) => record.typeName === 'binding')).toEqual([
    expect.objectContaining({ fromId: 'shape:arrow', toId: 'shape:keep' }),
  ]);
});

it('rejects a planned layer reorder after the owner changes the same index', () => {
  const snapshot = decodeBoardSnapshot(emptyBoardSnapshot());
  const storage = new InMemorySyncStorage<TLRecord>({ snapshot });
  const create = boardAgentSteps([
    {
      op: 'createShapes',
      shapes: [{ shapeId: 'group', shape: { type: 'group', props: {}, index: 'a1' } }],
    },
  ]);
  stageBoardAgentBatch(storage, create, planBoardAgentSteps(snapshot, create));
  const reorder = boardAgentSteps([
    {
      op: 'updateShapes',
      shapes: [{ shapeId: 'group', shape: { index: 'a2' } }],
    },
  ]);
  const plan = planBoardAgentSteps(storage.getSnapshot(), reorder);
  storage.transaction((tx) => {
    const shape = tx.get('shape:group');
    if (shape?.typeName !== 'shape') throw new Error('Expected a board shape.');
    tx.set(shape.id, { ...shape, index: 'a3' as typeof shape.index });
  });

  expect(() => stageBoardAgentBatch(storage, reorder, plan)).toThrow(
    expect.objectContaining({ code: 'LIVE_EDIT_CONFLICT' }),
  );
  expect(storage.transaction((tx) => tx.get('shape:group')).result).toMatchObject({ index: 'a3' });
});

it('caps board operation count and shape changes across operations', () => {
  const shape = { shapeId: 'shape', shape: { x: 1 } };
  const operation = { op: 'updateShapes', shapes: [shape] } as const;
  expect(() =>
    validateOperations(Array.from({ length: 501 }, () => ({ ...operation, shapes: [shape] }))),
  ).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  expect(() =>
    validateOperations([
      { ...operation, shapes: Array.from({ length: 500 }, () => shape) },
      { ...operation, shapes: [shape] },
    ]),
  ).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
});

interface Event {
  type: string;
  data?: Record<string, unknown> | Event[];
  diff?: Record<string, unknown>;
  isReadonly?: boolean;
  clientClock?: number;
}

describePostgres('tldraw board gateway on PostgreSQL', () => {
  it('commits edits, strips untrusted presence, restores epochs and scopes assets', async () => {
    const port = await availablePort();
    const origin = `http://127.0.0.1:${port}`;
    const name = `shelf_board_${randomBytes(8).toString('hex')}`;
    const url = new URL(adminUrl ?? 'postgres://localhost/postgres');
    const admin = new Pool({ connectionString: url.toString() });
    await admin.query(`create database ${name}`);
    url.pathname = `/${name}`;
    const database = createPostgresDatabase({ connectionString: url.toString() });
    const pg = new Pool({ connectionString: url.toString() });
    const repositories = createPostgresLiveRepositories(database);
    const root = await mkdtemp(join(tmpdir(), 'shelf-board-'));
    const store = new LocalContentStorage({ root });
    const errors: unknown[] = [];
    const now = () => new Date();
    const sealer = createLiveSealer({
      contentStore: store,
      contentReader: store,
      source: boardSnapshotSource,
    });
    const scheduled = new Set<Promise<void>>();
    const grouping = createLiveGroupingService({
      repositories,
      sealer,
      now,
      schedule(delay, run) {
        const timer = setTimeout(() => {
          const pending = run().catch((error: unknown) => {
            errors.push(error);
          });
          scheduled.add(pending);
          void pending.then(() => scheduled.delete(pending));
        }, delay);
        return () => clearTimeout(timer);
      },
      onError: (error) => errors.push(error),
    });
    const connections: WebSocket[] = [];
    let app: Awaited<ReturnType<typeof createShelfApp>> | undefined;
    try {
      await migratePostgresToLatest(database);
      await pg.query(
        "insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id) values ($1, 'live', 'Board', 'workspace', 'installation')",
        [artifactId],
      );
      await repositories.initialize({
        artifactId,
        liveType: 'board',
        editMode: 'open',
        engineVersion: '5.6.2',
        state: emptyBoardSnapshot(),
      });
      let checkAuthority = async () => true;
      const dependencies = {
        repositories: {
          ...repositories,
          transaction<Result>(
            artifact: string,
            run: Parameters<typeof repositories.transaction<Result>>[1],
            options?: Parameters<typeof repositories.transaction<Result>>[2],
          ) {
            const work = (tx: typeof repositories) =>
              run({ ...tx, isMemberAuthorityActive: () => checkAuthority() });
            return options === undefined
              ? repositories.transaction(artifact, work)
              : repositories.transaction(artifact, work, options);
          },
        },
        grouping,
        now,
        onError: (error: unknown) => errors.push(error),
      };
      expect(createBoardEngine(dependencies, '')).toBeUndefined();
      const board = createBoardEngine(dependencies, 'server-test-only');
      if (board === undefined) throw new Error('Board engine missing.');
      const engines = createLiveEngineRegistry();
      const shares = new MemoryShareRepository(new MemoryRevisionRepository());
      const share: StoredShare = {
        shareId: 'shr_0123456789abcdefghijkl',
        artifactId,
        installationId: 'installation',
        workspaceId: 'workspace',
        accessType: 'public',
        publicCode: 'abcDEF012345',
        target: { mode: 'latest' },
        commentPolicy: 'off',
        createdAt: now().toISOString(),
        createdByActorId: 'owner',
        expiresAt: null,
        maxSessions: null,
        sessionsUsed: 0,
        revokedAt: null,
        revokedByActorId: null,
      };
      vi.spyOn(shares, 'findShareByPublicCode').mockResolvedValue(share);
      const fixtureHtml = await readFile(new URL('fixtures/board-presence.html', import.meta.url));
      app = await createShelfApp({
        stagingRoot: root,
        dashboardAccess: {} as DashboardAccessService,
        authenticator: {
          async authenticate() {},
          async authenticateLive(request) {
            const actorId = request.headers.authorization;
            if (actorId === undefined) return undefined;
            return {
              kind: actorId === 'agent' ? 'access-credential' : 'human-session',
              id: actorId,
              actorId,
              displayName: actorId === 'agent' ? 'Fixture Agent' : 'Board Owner',
              installationId: 'installation',
              async isActive() {
                return true;
              },
            };
          },
        },
        authorizer: { async authorize() {} },
        contentStore: store,
        contentReader: store,
        shareRepository: shares,
        live: {
          origin,
          engines,
          boardAssetMaxBytes: 80,
          board: {
            ...board,
            register(fastify, appDependencies, live, mintAgentTicket) {
              board.register(fastify, appDependencies, live, mintAgentTicket);
              fastify.get('/board-presence-test', (_request, reply) =>
                reply.type('text/html').send(fixtureHtml),
              );
            },
          },
          artifacts: {
            async findActiveLiveArtifact(id) {
              const settings = await repositories.getSettings(id);
              if (settings === undefined) return undefined;
              return {
                installationId: 'installation',
                workspaceId: 'workspace',
                engine: 'tldraw',
                ...settings,
              };
            },
            async mayEdit(_artifact, authority) {
              return authority.actorId === 'owner' || authority.actorId === 'agent';
            },
          },
        },
      });
      const api = app;
      const endpoint = await api.listen({ host: '127.0.0.1', port });
      const wsUrl = `${endpoint.replace('http:', 'ws:')}/api/v1/live/connect`;
      const mint = async (actor: string, permission: 'edit' | 'view') => {
        const response = await api.inject({
          method: 'POST',
          url: '/api/v1/live/tickets',
          headers: { authorization: actor },
          payload: { artifactId, engine: 'tldraw', permission },
        });
        expect(response.statusCode).toBe(200);
        return { artifactId, engine: 'tldraw' as const, ...response.json<{ ticket: string }>() };
      };
      const open = async (actor: string, permission: 'edit' | 'view') => {
        const proof = await mint(actor, permission);
        const socket = new WebSocket(wsUrl, { origin });
        connections.push(socket);
        const events: Event[] = [];
        socket.on('message', (bytes) => {
          const event: Event = JSON.parse(bytes.toString()) as Event;
          events.push(event);
          if (event.type === 'data' && Array.isArray(event.data)) events.push(...event.data);
        });
        await once(socket, 'open');
        socket.send(
          JSON.stringify({
            type: 'connect',
            connectRequestId: 'connect',
            protocolVersion: 8,
            lastServerClock: -1,
            schema: boardSchema.serialize(),
            ...proof,
          }),
        );
        await vi.waitFor(() =>
          expect(events[0]).toMatchObject({ type: 'connect', isReadonly: permission === 'view' }),
        );
        return { socket, events };
      };
      const editor = await open('owner', 'edit');
      const viewer = await open('viewer', 'view');
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
      try {
        const bounded = await open('viewer', 'view');
        bounded.socket.send('{"type":"ping"}');
        await vi.waitFor(() => expect(bounded.events).toContainEqual({ type: 'pong' }));
        for (let index = 0; index < 128; index += 1) bounded.socket.send('{"type":"ping"}');
        await vi.waitFor(() => expect(bounded.socket.readyState).toBe(WebSocket.CLOSED));
      } finally {
        clock.mockRestore();
      }
      const forged = InstancePresenceRecordType.create({
        id: InstancePresenceRecordType.createId(),
        userId: createUserId('forged'),
        userName: 'Forged Name',
        color: '#123456',
        currentPageId: PageRecordType.createId('page'),
        meta: { kind: 'agent' },
      });
      const sendPush = ({ socket }: typeof viewer, clientClock: number, fields: object) =>
        socket.send(JSON.stringify({ type: 'push', clientClock, ...fields }));
      sendPush(viewer, 1, { diff: { [page.id]: ['put', page] }, presence: ['put', forged] });
      await vi.waitFor(() =>
        expect(viewer.events).toContainEqual(
          expect.objectContaining({ type: 'push_result', clientClock: 1 }),
        ),
      );
      expect(await repositories.readState(artifactId)).toMatchObject({
        state: { committedSequence: 0 },
      });
      expect(JSON.stringify(editor.events)).not.toContain('forged');
      expect(JSON.stringify(editor.events)).not.toContain(page.id);

      const viewerDiffs = () => viewer.events.flatMap(({ diff }) => Object.values(diff ?? {}));
      const started = performance.now();
      const forgedUser = UserRecordType.create({ id: createUserId('forged'), name: 'Forged Name' });
      sendPush(editor, 1, {
        diff: { [page.id]: ['put', page], [forgedUser.id]: ['put', forgedUser] },
        presence: ['put', forged],
      });
      await vi.waitFor(() => {
        expect(viewer.events).toContainEqual(
          expect.objectContaining({
            type: 'patch',
            diff: expect.objectContaining({ [page.id]: ['put', page] }),
          }),
        );
        expect(viewerDiffs()).toContainEqual([
          'put',
          expect.objectContaining({
            typeName: 'instance_presence',
            userId: 'user:owner',
            userName: 'Board Owner',
            color: '#FF0000',
            meta: {},
          }),
        ]);
        expect(editor.events).toContainEqual(
          expect.objectContaining({
            type: 'custom',
            data: expect.objectContaining({ type: 'saved', sequence: 1 }),
          }),
        );
      });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(JSON.stringify(viewer.events)).not.toContain('forged');
      const committed = await repositories.readState(artifactId);
      if (committed === undefined) throw new Error('Board state missing.');
      expect(committed.state.committedSequence).toBe(1);
      expect(
        decodeBoardSnapshot(committed.state.state).documents.map(({ state }) => state.id),
      ).toContain(page.id);
      await expect(repositories.getOpenGroup(artifactId)).resolves.toBeDefined();
      const disconnected = Promise.withResolvers<string | null>();
      const { lastEditorDisconnected } = grouping;
      const disconnect = vi
        .spyOn(grouping, 'lastEditorDisconnected')
        .mockImplementationOnce((input) => {
          const sealed = lastEditorDisconnected(input);
          void sealed.then(disconnected.resolve).catch(disconnected.reject);
          return sealed;
        });
      editor.socket.close();
      const firstRevision = await disconnected.promise.finally(() => disconnect.mockRestore());
      if (firstRevision === null) throw new Error('Board revision missing.');
      expect(firstRevision).toMatch(/^rev_/u);
      expect(await repositories.readLiveSnapshot(artifactId, firstRevision)).toBeDefined();
      const activeEditor = await open('owner', 'edit');

      const op = {
        artifactId,
        actorId: 'agent',
        idempotencyKey: 'agent-edit',
        name: 'Shelf Agent',
        authority: {
          kind: 'access-credential' as const,
          id: 'agent',
          actorId: 'agent',
          installationId: 'installation',
          async isActive() {
            return true;
          },
        },
        operations: [
          {
            op: 'createShapes' as const,
            shapes: [{ shapeId: 'group', shape: { type: 'group', props: {}, x: 80, y: 100 } }],
          },
        ],
      };
      const forgedTicket = await api.inject({
        method: 'POST',
        url: '/api/v1/live/tickets',
        headers: { authorization: 'agent' },
        payload: {
          artifactId,
          engine: 'tldraw',
          permission: 'edit',
          agent: { actorId: 'agent', name: 'Forged Agent' },
        },
      });
      expect(forgedTicket.statusCode).toBe(200);
      const headless = await connectHeadlessBoardPeer(wsUrl, origin, {
        artifactId,
        engine: 'tldraw',
        ticket: forgedTicket.json<{ ticket: string }>().ticket,
      });
      try {
        await vi.waitFor(() =>
          expect(viewerDiffs()).toContainEqual([
            'put',
            expect.objectContaining({
              typeName: 'instance_presence',
              userId: 'user:agent',
              userName: 'Fixture Agent',
              color: '#FF0000',
              meta: { kind: 'agent' },
              chatMessage: '',
            }),
          ]),
        );
      } finally {
        headless.close();
      }

      let result: Awaited<ReturnType<typeof board.applyBoardOperations>> | undefined;
      const chromiumPath = process.env.SHELF_BOARD_CHROMIUM;
      if (chromiumPath === undefined) {
        result = await board.applyBoardOperations(op);
      } else {
        const browsers: Browser[] = [];
        try {
          for (const _ of [1, 2])
            browsers.push(await chromium.launch({ executablePath: chromiumPath }));
          const browserPages = await Promise.all(
            browsers.map(async (browser) => {
              const boardPage = await browser.newPage();
              boardPage.on('pageerror', (error) => errors.push(error.message));
              const proof = await mint('viewer', 'view');
              await boardPage.goto(`${origin}/board-presence-test`);
              await boardPage.evaluate(
                ({ ticket, schema }) => {
                  const fixture = window as unknown as {
                    joinBoard(proof: unknown, schema: unknown): void;
                  };
                  fixture.joinBoard(ticket, schema);
                },
                { ticket: proof, schema: boardSchema.serialize() },
              );
              await expectBrowser(boardPage.locator('#connection')).toHaveText('Connected');
              return boardPage;
            }),
          );
          const lock = await pg.connect();
          let edit: ReturnType<typeof board.applyBoardOperations> | undefined;
          try {
            await lock.query('begin');
            await lock.query('select 1 from shelf_artifacts where artifact_id = $1 for update', [
              artifactId,
            ]);
            edit = board.applyBoardOperations(op);
            void edit.catch(() => undefined);
            await Promise.all(
              browserPages.map((boardPage) =>
                expectBrowser(boardPage.getByRole('status')).toHaveText(
                  'Shelf Agent · Editing the board',
                  { timeout: 2_500 },
                ),
              ),
            );
            const saved = await pg.query<{ committed_sequence: string }>(
              'select committed_sequence from shelf_live_state where artifact_id = $1',
              [artifactId],
            );
            expect(saved.rows[0]?.committed_sequence).toBe('1');
          } finally {
            await lock.query('rollback');
            lock.release();
          }
          await Promise.all(
            browserPages.map((boardPage) =>
              expectBrowser(boardPage.locator('#cursor')).toHaveAttribute(
                'data-seen',
                '80,100,Shelf Agent,Editing the board',
              ),
            ),
          );
          result = await edit;
          await Promise.all(
            browserPages.map((boardPage) =>
              Promise.all([
                expectBrowser(boardPage.getByRole('status')).toBeEmpty(),
                expectBrowser(boardPage.locator('#cursor')).toBeEmpty(),
              ]),
            ),
          );
        } finally {
          await Promise.all(browsers.map((browser) => browser.close()));
        }
      }
      expect(result).toEqual({ epoch: 1, committedSequence: 2, committedProgress: 1 });
      expect(await board.applyBoardOperations(op)).toEqual(result);
      await vi.waitFor(() => {
        expect(JSON.stringify(viewer.events)).toContain('shape:group');
        expect(viewer.events).toContainEqual(
          expect.objectContaining({
            type: 'custom',
            data: expect.objectContaining({
              type: 'agentPresence',
              actorId: 'agent',
              active: true,
            }),
          }),
        );
      });

      const changes = await board.applyBoardOperations({
        artifactId,
        actorId: 'agent',
        idempotencyKey: 'agent-connect',
        authority: op.authority,
        operations: [
          {
            op: 'createShapes',
            shapes: [{ shapeId: 'second', shape: { type: 'group', props: {}, x: 100 } }],
          },
          { op: 'updateShapes', shapes: [{ shapeId: 'group', shape: { x: 20 } }] },
          { op: 'connect', connectorId: 'arrow', fromShapeId: 'group', toShapeId: 'second' },
        ],
      });
      expect(changes).toMatchObject({ committedSequence: 5, committedProgress: 3 });
      const connected = await repositories.readState(artifactId);
      if (connected === undefined) throw new Error('Connected board missing.');
      const records = decodeBoardSnapshot(connected.state.state).documents.map(
        ({ state }) => state,
      );
      expect(records).toContainEqual(expect.objectContaining({ id: 'shape:arrow', type: 'arrow' }));
      expect(records.filter(({ typeName }) => typeName === 'binding')).toHaveLength(2);
      expect(records).toContainEqual(expect.objectContaining({ id: 'shape:group', x: 20 }));
      await board.applyBoardOperations({
        artifactId,
        actorId: 'agent',
        idempotencyKey: 'agent-delete',
        authority: op.authority,
        operations: [{ op: 'deleteShapes', shapeIds: ['group'] }],
      });
      const deleted = await repositories.readState(artifactId);
      if (deleted === undefined) throw new Error('Updated board missing.');
      const afterDeletion = decodeBoardSnapshot(deleted.state.state);
      expect(afterDeletion.tombstones).toHaveProperty('shape:group');
      expect(
        afterDeletion.documents.filter(({ state }) => state.typeName === 'binding'),
      ).toHaveLength(1);

      const path = `/api/v1/live/${artifactId}/assets`;
      const image = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH9sAAAAASUVORK5CYII=',
        'base64',
      );
      const multipart = (bytes: Buffer) =>
        Buffer.concat([
          Buffer.from(
            '--board-img\r\nContent-Disposition: form-data; name="file"; filename="pixel.png"\r\nContent-Type: image/png\r\n\r\n',
          ),
          bytes,
          Buffer.from('\r\n--board-img--\r\n'),
        ]);
      const upload = (actor: string, bytes = image) =>
        api.inject({
          method: 'POST',
          url: path,
          headers: {
            authorization: actor,
            'content-type': 'multipart/form-data; boundary=board-img',
          },
          payload: multipart(bytes),
        });
      expect((await upload('viewer')).statusCode).toBe(403);
      const beforeUpload = (await store.inventory()).sealed.length;
      const transact = repositories.transaction.bind(repositories);
      const transaction = vi.spyOn(repositories, 'transaction');
      const writeFailed = new Error('Write failed.');
      const directRegistration = vi.spyOn(repositories, 'registerLiveAsset');
      directRegistration.mockRejectedValueOnce(writeFailed);
      transaction.mockImplementationOnce((id, work, options) =>
        transact(
          id,
          (tx) =>
            work({
              ...tx,
              registerLiveAsset: vi.fn().mockRejectedValue(writeFailed),
            }),
          options,
        ),
      );
      expect((await upload('owner')).statusCode).toBe(500);
      expect((await store.inventory()).sealed).toHaveLength(beforeUpload);
      directRegistration.mockRestore();
      transaction.mockImplementationOnce(async (id, work, options) => {
        await transact(id, work, options);
        throw new Error('Commit acknowledgement lost.');
      });
      expect((await upload('owner')).statusCode).toBe(500);
      expect((await store.inventory()).sealed).toHaveLength(beforeUpload + 1);
      transaction.mockRestore();
      const [uploaded, duplicate] = await Promise.all([upload('owner'), upload('owner')]);
      expect(uploaded.statusCode, uploaded.body).toBe(201);
      expect(duplicate.statusCode, duplicate.body).toBe(201);
      expect(duplicate.json()).toEqual(uploaded.json());
      expect((await store.inventory()).sealed).toHaveLength(beforeUpload + 1);
      const overflow = await upload('owner', Buffer.concat([image, Buffer.of(0)]));
      expect(overflow.statusCode).toBe(413);
      expect(overflow.json()).toMatchObject({ error: { code: 'LIVE_STATE_TOO_LARGE' } });
      expect((await store.inventory()).sealed).toHaveLength(beforeUpload + 1);
      const assetUrl = uploaded.json<{ src: string }>().src;
      expect((await api.inject({ url: assetUrl })).statusCode).toBe(401);
      expect(
        (await api.inject({ url: assetUrl, headers: { authorization: 'viewer' } })).rawPayload,
      ).toEqual(image);
      const publicAssetUrl = `/api/v1/public/shares/by-selector/${share.publicCode}/live/assets/${assetUrl.split('/').at(-1)}`;
      const publicAsset = () => api.inject({ url: publicAssetUrl });
      expect((await publicAsset()).statusCode).toBe(404);
      const asset = boardSchema.types.asset.create({
        id: boardSchema.types.asset.createId('pixel'),
        type: 'image',
        props: {
          src: assetUrl,
          w: 1,
          h: 1,
          name: 'Pixel',
          isAnimated: false,
          mimeType: 'image/png',
        },
      });
      sendPush(activeEditor, 1, { diff: { [asset.id]: ['put', asset] } });
      await vi.waitFor(async () =>
        expect((await repositories.readState(artifactId))?.state.committedSequence).toBe(7),
      );
      expect((await publicAsset()).statusCode).toBe(404);
      const unplaced = await grouping.checkpoint({ artifactId, epoch: 1 });
      if (unplaced === null) throw new Error('Expected a board revision for the asset record.');
      const unplacedSnapshot = await repositories.readLiveSnapshot(artifactId, unplaced);
      expect(unplacedSnapshot?.entries.map(({ path: entry }) => entry)).not.toContain(
        `assets/${assetUrl.split('/').at(-1)}`,
      );
      await board.applyBoardOperations({
        ...op,
        idempotencyKey: 'place-pixel',
        operations: [
          {
            op: 'createShapes',
            shapes: [
              {
                shapeId: 'pixel',
                shape: {
                  type: 'image',
                  props: {
                    w: 1,
                    h: 1,
                    assetId: asset.id,
                    playing: false,
                    url: '',
                    crop: null,
                    flipX: false,
                    flipY: false,
                    altText: '',
                  },
                },
              },
            ],
          },
        ],
      });
      expect((await publicAsset()).rawPayload).toEqual(image);
      const settings = await repositories.getSettings(artifactId);
      if (settings === undefined) throw new Error('The board settings are missing.');
      const adapter = createBoardContentAdapter(repositories, board.applyBoardOperations, {
        contentReader: store,
        maxAssetBytes: image.byteLength,
      });
      const exportBoard = () => adapter.read(settings, 'tldr', new AbortController().signal);
      const unavailable = { code: 'CONTENT_UNAVAILABLE', retryable: true };
      const readAsset = vi.spyOn(repositories, 'readLiveAsset').mockResolvedValueOnce(undefined);
      const readBytes = vi.spyOn(store, 'read');
      try {
        await expect(exportBoard()).rejects.toMatchObject(unavailable);
        readBytes.mockRejectedValueOnce(new Error('Image object is missing.'));
        await expect(exportBoard()).rejects.toMatchObject(unavailable);
        readBytes.mockResolvedValueOnce(
          (async function* () {
            yield image.subarray(0, 1);
          })(),
        );
        await expect(exportBoard()).rejects.toMatchObject(unavailable);
      } finally {
        readAsset.mockRestore();
        readBytes.mockRestore();
      }
      const exported = await exportBoard();
      const embedded = `data:image/png;base64,${image.toString('base64')}`;
      expect(exported.content).toMatchObject({
        records: expect.arrayContaining([
          expect.objectContaining({
            id: asset.id,
            props: expect.objectContaining({ src: embedded }),
          }),
          expect.objectContaining({
            id: 'shape:pixel',
            props: expect.objectContaining({ assetId: asset.id }),
          }),
        ]),
      });
      expect(JSON.stringify(exported.content)).not.toContain(assetUrl);
      await board.applyBoardOperations({
        ...op,
        idempotencyKey: 'remove-pixel',
        operations: [{ op: 'deleteShapes', shapeIds: ['pixel'] }],
      });
      expect((await publicAsset()).statusCode).toBe(404);

      const committing = Promise.withResolvers<undefined>();
      const commitAllowed = Promise.withResolvers<undefined>();
      const ownerPage = PageRecordType.create({
        id: PageRecordType.createId('while-agent-saves'),
        name: 'Written during the agent commit',
        index: 'a3' as never,
      });
      let authorityChecks = 0;
      checkAuthority = async () => {
        authorityChecks += 1;
        if (authorityChecks === 2) {
          committing.resolve(undefined);
          await commitAllowed.promise;
        }
        return true;
      };
      const startPaced = viewer.events.length;
      const paced = board.applyBoardOperations({
        ...op,
        idempotencyKey: 'paced-shapes',
        operations: [
          {
            op: 'createShapes',
            shapes: ['paced-first', 'paced-second'].map((shapeId) => ({
              shapeId,
              shape: { type: 'group', props: {} },
            })),
          },
        ],
      });
      try {
        await committing.promise;
        const duringCommit = activeEditor.events.length;
        sendPush(activeEditor, 2, { diff: { [ownerPage.id]: ['put', ownerPage] } });
        // A subsequent pong confirms the room received the push while its commit was held.
        activeEditor.socket.send('{"type":"ping"}');
        await vi.waitFor(() =>
          expect(activeEditor.events.slice(duringCommit)).toContainEqual({ type: 'pong' }),
        );
        expect(activeEditor.socket.readyState).toBe(WebSocket.OPEN);
      } finally {
        commitAllowed.resolve(undefined);
      }
      await expect(paced).resolves.toMatchObject({ committedProgress: 1 });
      await vi.waitFor(() => {
        const patches = viewer.events.slice(startPaced).filter(({ type }) => type === 'patch');
        const first = patches.findIndex(({ diff }) => diff?.['shape:paced-first'] !== undefined);
        const second = patches.findIndex(({ diff }) => diff?.['shape:paced-second'] !== undefined);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBeGreaterThan(first);
      });
      await vi.waitFor(async () => {
        const savedBoard = await repositories.readState(artifactId);
        expect(
          savedBoard &&
            decodeBoardSnapshot(savedBoard.state.state).documents.map(({ state }) => state.id),
        ).toContain(ownerPage.id);
      });
      expect(activeEditor.socket.readyState).toBe(WebSocket.OPEN);

      const startDeletion = viewer.events.length;
      await board.applyBoardOperations({
        ...op,
        idempotencyKey: 'paced-deletion',
        operations: [{ op: 'deleteShapes', shapeIds: ['paced-first', 'paced-second'] }],
      });
      await vi.waitFor(() => {
        const patches = viewer.events.slice(startDeletion).filter(({ type }) => type === 'patch');
        const first = patches.findIndex(({ diff }) => diff?.['shape:paced-first'] !== undefined);
        const second = patches.findIndex(({ diff }) => diff?.['shape:paced-second'] !== undefined);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBeGreaterThan(first);
      });

      const epochChanged = once(activeEditor.socket, 'close');
      const restore = createLiveRestoreService({
        repositories,
        sealer,
        contentReader: store,
        now,
        onEpochChanged: ({ epoch }) => board.invalidateEpoch(artifactId, epoch),
      });
      expect(
        await restore.restore({
          artifactId,
          epoch: 1,
          revisionId: firstRevision,
          actorId: 'owner',
        }),
      ).toMatchObject({ epoch: 2 });
      await epochChanged;
      const reloaded = await open('owner', 'edit');
      expect(JSON.stringify(reloaded.events[0])).toContain(page.id);
      expect(JSON.stringify(reloaded.events[0])).not.toContain('shape:group');
      expect(errors).toEqual([]);

      const pausedEditor = await open('owner', 'edit');
      const blockedPage = PageRecordType.create({
        id: PageRecordType.createId('blocked'),
        name: 'Blocked save',
        index: 'a4' as never,
      });
      const blockedWriter = await pg.connect();
      const deadline = once(reloaded.socket, 'close');
      try {
        await blockedWriter.query('begin');
        await blockedWriter.query(
          'select 1 from shelf_artifacts where artifact_id = $1 for update',
          [artifactId],
        );
        sendPush(reloaded, 1, { diff: { [blockedPage.id]: ['put', blockedPage] } });
        await vi.waitFor(() =>
          expect(reloaded.events).toContainEqual(
            expect.objectContaining({
              type: 'push_result',
              clientClock: 1,
            }),
          ),
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 1_050);
        });
        const paused = once(pausedEditor.socket, 'close');
        sendPush(pausedEditor, 1, { diff: { [blockedPage.id]: ['put', blockedPage] } });
        await paused;
        await deadline;
      } finally {
        await blockedWriter.query('rollback');
        blockedWriter.release();
      }
      const recovered = await open('owner', 'edit');
      expect(recovered.events[0]?.diff).not.toHaveProperty(blockedPage.id);

      const transactions = vi.spyOn(repositories, 'transaction');
      const closingPeer = once(recovered.socket, 'close');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        recovered.socket.close();
        await closingPeer;
        await vi.advanceTimersByTimeAsync(60_001);
      } finally {
        vi.useRealTimers();
      }
      transactions.mockClear();
      const rehydrated = await open('viewer', 'view');
      expect(transactions).toHaveBeenCalledWith(artifactId, expect.any(Function));
      expect(JSON.stringify(rehydrated.events[0])).toContain(page.id);
      transactions.mockRestore();

      const lockedEditor = await open('owner', 'edit');
      const proceed = Promise.withResolvers<undefined>();
      const liveTransaction = repositories.transaction;
      const pauseSnapshot = vi
        .spyOn(repositories, 'transaction')
        .mockImplementationOnce(async (...args) => {
          await proceed.promise;
          return liveTransaction(...args);
        });
      const prior = (await repositories.readState(artifactId))?.state.committedSequence;
      sendPush(lockedEditor, 1, { diff: { [blockedPage.id]: ['put', blockedPage] } });
      try {
        await vi.waitFor(() => expect(pauseSnapshot).toHaveBeenCalled());
        await repositories.setEditMode({ artifactId, epoch: 2, editMode: 'locked' });
      } finally {
        proceed.resolve(undefined);
        pauseSnapshot.mockRestore();
      }
      await vi.waitFor(() => expect(lockedEditor.socket.readyState).toBe(WebSocket.CLOSED));
      expect((await repositories.readState(artifactId))?.state.committedSequence).toBe(prior);
      await repositories.setEditMode({ artifactId, epoch: 2, editMode: 'open' });

      await app.close();
      app = undefined;
      await checkBoardCrashRecovery({
        connectionString: url.toString(),
        root,
        pg,
        artifactId,
        port: availablePort,
      });
    } finally {
      for (const socket of connections) socket.terminate();
      await app?.close();
      grouping.close();
      await Promise.all(scheduled);
      await pg.end();
      await database.destroy();
      await admin.query(`drop database ${name} with (force)`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }, 35_000);
});
