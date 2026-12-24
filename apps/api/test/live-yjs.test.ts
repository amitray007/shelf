import { type ChildProcess, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { MessageType } from '@hocuspocus/server';
import { LIVE_YJS_SAVE_ID_TRAILER, LIVE_YJS_UPDATE_REJECTED } from '@shelf/contracts';
import {
  createLiveGroupingService,
  createLiveInitialSeal,
  createLiveRestoreService,
  createLiveSealer,
  ShelfCoreError,
} from '@shelf/core';
import {
  initializeSheet,
  setSheetCells,
  sheetAxes,
  sheetCellId,
  sheetModel,
} from '@shelf/core/live/sheets';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
  PostgresRevisionRepository,
} from '@shelf/postgres';
import { LocalContentStorage } from '@shelf/storage';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type RawData, WebSocket } from 'ws';
import { encodeAwarenessUpdate } from 'y-protocols/awareness';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';

import { createShelfApp } from '../dist/app.js';
import {
  AuthFirstYjsProvider,
  YJS_EPOCH_CHANGED_CLOSE_CODE,
} from '../src/live/engines/yjs/provider.js';
import { yjsSnapshotSource } from '../src/live/snapshot.js';
import { createSheetAdapter } from '../src/live/sheets/adapter.js';
import { EMPTY_YJS_UPDATE, frameBytes, readFrame } from '../src/live/engines/yjs/wire.js';
import { openYjsTestServer } from './fixtures/live-yjs-server.mjs';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const origin = 'https://shelf.test';
const describePostgres = adminUrl === undefined ? describe.skip : describe;

function peer(url: string, artifactId: string, ticket: string) {
  const messages: string[] = [];
  const stateless = new EventTarget();
  const closeCodes: number[] = [];
  const document = new Y.Doc();
  const websocket = new HocuspocusProviderWebsocket({
    url,
    autoConnect: false,
    maxAttempts: 1,
    WebSocketPolyfill: class extends WebSocket {
      constructor(address: string) {
        super(address, { origin });
      }
    },
  });
  const provider = new AuthFirstYjsProvider({
    document,
    name: artifactId,
    token: ticket,
    websocketProvider: websocket,
    onStateless: ({ payload }) => {
      messages.push(payload);
      stateless.dispatchEvent(new CustomEvent('message', { detail: payload }));
    },
    onClose: ({ event }) => {
      closeCodes.push(event.code);
      websocket.disconnect();
    },
  });
  provider.attach();
  void websocket.connect().catch(() => undefined);
  return {
    provider,
    document,
    messages,
    stateless,
    closeCodes,
    socket: () => websocket.webSocket as unknown as WebSocket,
    awareness: () => Array.from(provider.awareness?.getStates().values() ?? []),
    close() {
      provider.destroy();
      websocket.destroy();
      document.destroy();
    },
  };
}

async function sendRawWrite(
  client: ReturnType<typeof peer>,
  subtype: number,
  update: Uint8Array,
  saveId?: number,
): Promise<number> {
  const socket = client.socket();
  const response = Promise.withResolvers<number>();
  const onMessage = (data: RawData, binary: boolean) => {
    if (!binary) return;
    const { type, decoder } = readFrame(frameBytes({ data, binary }));
    if (type === MessageType.SyncStatus) response.resolve(decoding.readVarUint(decoder));
  };
  const onClose = () => response.resolve(-1);
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, client.provider.effectiveName);
  encoding.writeVarUint(encoder, MessageType.Sync);
  encoding.writeVarUint(encoder, subtype);
  encoding.writeVarUint8Array(encoder, update);
  if (saveId !== undefined) {
    encoding.writeVarUint(encoder, LIVE_YJS_SAVE_ID_TRAILER);
    encoding.writeVarUint(encoder, saveId);
  }
  socket.on('message', onMessage);
  socket.once('close', onClose);
  try {
    socket.send(encoding.toUint8Array(encoder));
    return await response.promise;
  } finally {
    socket.off('message', onMessage);
    socket.off('close', onClose);
  }
}

describePostgres('Yjs gateway with committed PostgreSQL state', () => {
  const databaseName = `shelf_yjs_${randomBytes(8).toString('hex')}`;
  const url = new URL(adminUrl ?? 'postgres://localhost/postgres');
  url.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl });
  const sql = new Pool({ connectionString: url.href });
  const database = createPostgresDatabase({ connectionString: url.href });
  const repos = createPostgresLiveRepositories(database);
  const cleanup: (() => unknown)[] = [];
  let created = false;

  beforeAll(async () => {
    await admin.query(`create database ${databaseName}`);
    created = true;
    await migratePostgresToLatest(database);
  });

  afterEach(async () => {
    for (const dispose of cleanup.splice(0).toReversed()) await dispose();
  });

  afterAll(async () => {
    await sql.end();
    await database.destroy();
    if (created) await admin.query(`drop database ${databaseName} with (force)`);
    await admin.end();
  });

  async function artifact(
    liveType: 'doc' | 'sheet' | 'data' | 'slides' = 'doc',
    installationId = 'installation',
    sheetRows = 2,
  ) {
    const artifactId = `art_${randomBytes(16).toString('base64url')}`;
    await sql.query(
      "insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id) values ($1, 'live', 'Example', 'workspace', $2)",
      [artifactId, installationId],
    );
    const state = new Y.Doc();
    if (liveType === 'sheet') initializeSheet(state, sheetRows, 2);
    else if (liveType === 'doc') state.getMap('doc').set('block', 'start');
    await repos.initialize({
      artifactId,
      editMode: 'open',
      liveType,
      engineVersion: '1',
      state: Y.encodeStateAsUpdate(state),
    });
    state.destroy();
    return artifactId;
  }

  async function open(
    hold?: (stage: string) => Promise<void>,
    options?: Parameters<typeof openYjsTestServer>[3],
    groupUpdates = false,
  ) {
    const server = await openYjsTestServer(database, hold, groupUpdates, options);
    cleanup.push(() => server.app.close());
    return server;
  }

  function richTextUpdate(type: 'doc' | 'slides', body: Y.XmlElement) {
    const doc = new Y.Doc();
    try {
      const root = doc.getXmlFragment('default');
      if (type === 'slides') {
        const slide = new Y.XmlElement('slide');
        slide.setAttribute('slideId', randomBytes(8).toString('hex'));
        slide.insert(0, [body]);
        root.push([slide]);
      } else {
        root.push([body]);
      }
      return Y.encodeStateAsUpdate(doc);
    } finally {
      doc.destroy();
    }
  }

  it.each(['doc', 'slides'] as const)(
    'rejects a nested %s tree before journaling and accepts a valid edit after reconnect',
    async (type) => {
      const artifactId = await artifact(type);
      const server = await open();
      const client = await connect(server, { artifactId });
      let nested = new Y.XmlElement('paragraph');
      for (let depth = 0; depth < 100; depth += 1) {
        const parent = new Y.XmlElement('blockquote');
        parent.insert(0, [nested]);
        nested = parent;
      }
      expect(await sendRawWrite(client, messageYjsUpdate, richTextUpdate(type, nested))).toBe(-1);
      expect(client.closeCodes).toContain(LIVE_YJS_UPDATE_REJECTED);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
      const fresh = await connect(server, { artifactId });
      expect(
        await sendRawWrite(
          fresh,
          messageYjsUpdate,
          richTextUpdate(type, new Y.XmlElement('paragraph')),
        ),
      ).toBe(1);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(1);
    },
  );

  it.each(['invalid schema', 'node count'] as const)(
    'rejects a slides update that exceeds the %s contract',
    async (kind) => {
      const artifactId = await artifact('slides');
      const server = await open();
      const client = await connect(server, { artifactId });
      const paragraph = new Y.XmlElement('paragraph');
      if (kind === 'invalid schema') {
        paragraph.insert(0, [new Y.XmlElement('paragraph')]);
      } else {
        paragraph.setAttribute('id', Array.from({ length: 100_001 }, () => 0) as unknown as string);
      }
      expect(
        await sendRawWrite(client, messageYjsUpdate, richTextUpdate('slides', paragraph)),
      ).toBe(-1);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
    },
  );

  it.each([
    { type: 'doc', frozen: false },
    { type: 'slides', frozen: false },
    { type: 'slides', frozen: true },
  ] as const)(
    'repairs a committed oversized $type group after startup (frozen=$frozen)',
    async ({ type, frozen }) => {
      const installationId = `oversized-${type}-${frozen}`;
      const artifactId = await artifact(type, installationId);
      const key = { artifactId, epoch: 1 };
      const root = await mkdtemp(join(tmpdir(), 'shelf-live-repair-'));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const storage = new LocalContentStorage({ root });
      const options = { source: yjsSnapshotSource, contentStore: storage, contentReader: storage };
      const initial = await createLiveInitialSeal(repos, options).sealInitial({
        artifactId,
        workspaceId: 'workspace',
        liveType: type,
        actorId: 'owner',
        title: 'Legacy tree',
        description: 'Repair fixture',
      });
      const legacy = new Y.Doc();
      cleanup.push(() => legacy.destroy());
      const fragment = legacy.getXmlFragment('default');
      Y.applyUpdate(legacy, richTextUpdate(type, new Y.XmlElement('paragraph')));
      const paragraph = (
        type === 'slides' ? (fragment.get(0) as Y.XmlElement).get(0) : fragment.get(0)
      ) as Y.XmlElement;
      paragraph.setAttribute('id', Array.from({ length: 100_001 }, () => 0) as unknown as string);

      // Seed journal entries acknowledged by an older server, bypassing current admission limits.
      const seed = (actorId: string, value: Uint8Array) =>
        repos.transaction(artifactId, async (tx) => {
          const at = new Date();
          const groupId = randomBytes(8).toString('hex');
          const sequence = await tx.append({ ...key, actorId, update: value });
          await tx.openGroup({ ...key, groupId, openedAt: at });
          await tx.recordStep({
            ...key,
            groupId,
            stepId: randomBytes(8).toString('hex'),
            actorId,
            startedAt: at,
            endedAt: at,
            firstSequence: sequence,
          });
          return tx.extendGroup({ ...key, groupId, lastEditAt: at, throughSequence: sequence });
        });
      const oversized = await seed('legacy-writer', Y.encodeStateAsUpdate(legacy));
      if (frozen) {
        await repos.freezeGroup(oversized, []);
        await seed('later-writer', richTextUpdate(type, new Y.XmlElement('paragraph')));
      }

      const errors: unknown[] = [];
      const grouping = createLiveGroupingService({
        repositories: repos,
        sealer: createLiveSealer(options),
        now: () => new Date(),
        schedule: () => () => undefined,
        onError: (error) => errors.push(error),
      });
      cleanup.push(() => grouping.close());
      await expect(grouping.sweepOrphans(installationId)).resolves.toEqual([]);
      expect(errors).toHaveLength(1);
      const gateway = await open(undefined, { grouping });
      const invalid = await connect(gateway, { artifactId });
      expect(
        await sendRawWrite(
          invalid,
          messageYjsUpdate,
          richTextUpdate(type, new Y.XmlElement('paragraph')),
        ),
      ).toBe(-1);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(frozen ? 2 : 1);

      const writer = await connect(gateway, { artifactId, actorId: 'repairer' });
      const before = Y.encodeStateVector(legacy);
      paragraph.removeAttribute('id');
      const text = new Y.XmlText();
      text.insert(0, 'repaired tree');
      paragraph.push([text]);
      expect(
        await sendRawWrite(writer, messageYjsUpdate, Y.encodeStateAsUpdate(legacy, before)),
      ).toBe(1);
      const repaired = await grouping.checkpoint(key);
      expect(repaired).toEqual(expect.any(String));
      const snapshot = await repos.readLiveSnapshot(artifactId, repaired ?? '');
      expect(
        snapshot?.steps?.map(({ actorId, firstSequence }) => [actorId, firstSequence]),
      ).toEqual(
        frozen
          ? [
              ['legacy-writer', 1],
              ['later-writer', 2],
              ['repairer', 3],
            ]
          : [
              ['legacy-writer', 1],
              ['repairer', 2],
            ],
      );
      expect(await repos.readLiveSnapshot(artifactId, initial.revisionId)).toBeDefined();
      expect(
        await sendRawWrite(
          writer,
          messageYjsUpdate,
          richTextUpdate(type, new Y.XmlElement('paragraph')),
        ),
      ).toBe(1);
      const next = await grouping.checkpoint(key);
      expect(next).toEqual(expect.any(String));
      expect(next).not.toBe(repaired);
    },
  );

  it.each([
    'slides export',
    'slot append read',
    'slot append stage',
    'restore state read',
    'restore group stage',
  ] as const)(
    'commits a Yjs edit during a slow %s',
    async (operation) => {
      const type = operation === 'slides export' ? 'slides' : 'doc';
      const artifactId = await artifact(type);
      const root = await mkdtemp(join(tmpdir(), 'shelf-live-io-'));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const store = new LocalContentStorage({ root });
      const started = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const slowMethod = operation.endsWith('stage') ? 'stage' : 'read';
      let armed = false;
      async function hold(method: 'read' | 'stage') {
        if (method !== slowMethod || !armed) return;
        armed = false;
        started.resolve(undefined);
        await resume.promise;
      }
      const contentStore = {
        async stage(...args: Parameters<typeof store.stage>) {
          await hold('stage');
          return store.stage(...args);
        },
        discard: vi.fn(store.discard.bind(store)),
        seal: store.seal.bind(store),
        deleteSealed: vi.fn(store.deleteSealed.bind(store)),
      };
      const contentReader = {
        async read(...args: Parameters<typeof store.read>) {
          await hold('read');
          return store.read(...args);
        },
      };
      const sealerOptions = { source: yjsSnapshotSource, contentStore, contentReader };
      const { revisionId } = await createLiveInitialSeal(repos, sealerOptions).sealInitial({
        artifactId,
        workspaceId: 'workspace',
        liveType: type,
        actorId: 'owner',
        title: 'I/O fixture',
        description: 'I/O fixture',
      });
      const restoring = operation.startsWith('restore');
      const gateway = await open(undefined, undefined, restoring);
      const client = await connect(gateway, { artifactId });
      const restore = createLiveRestoreService({
        repositories: repos,
        sealer: createLiveSealer(sealerOptions),
        contentReader,
        now: () => new Date(),
        onEpochChanged: gateway.engine.epochChanged,
      });
      const app = await createShelfApp({
        authenticator: {
          async authenticate() {
            return {
              installationId: 'installation',
              actorId: 'owner',
              authenticationMethod: 'access-credential',
            };
          },
        },
        authorizer: { authorize: () => Promise.resolve() },
        contentStore,
        contentReader,
        revisionRepository: new PostgresRevisionRepository(database),
        liveArtifacts: {
          persistence: {
            repositories: repos,
            create() {
              throw new Error('The I/O fixture creates its artifact before opening HTTP.');
            },
          },
          restore,
        },
      });
      cleanup.push(() => app.close());
      const member = `/api/v1/live/artifacts/${artifactId}`;
      const push = (idempotencyKey: string, value: string, padding = '') =>
        app.inject({
          method: 'POST',
          url: `${member}/slots/metrics/versions`,
          payload: { rows: [{ value, padding }], idempotencyKey },
        });
      const freezesSlots = operation === 'restore group stage';
      if (!restoring || freezesSlots) {
        await repos.declareSlot({
          artifactId,
          slotName: 'metrics',
          mode: 'append',
          retainVersions: 1,
          schema: { type: 'object', properties: { value: { type: 'string' } } },
        });
        expect((await push('initial', 'first', 'x'.repeat(270_000))).statusCode).toBe(200);
      }
      if (operation === 'slides export' || freezesSlots) {
        const chart = new Y.XmlElement('chart');
        chart.setAttribute('slot', 'metrics');
        chart.setAttribute('spec', {
          mark: 'bar',
          encoding: { x: { field: 'value', type: 'nominal' } },
        } as unknown as string);
        expect(await sendRawWrite(client, messageYjsUpdate, richTextUpdate(type, chart))).toBe(1);
      } else if (restoring) {
        expect(
          await sendRawWrite(
            client,
            messageYjsUpdate,
            richTextUpdate(type, new Y.XmlElement('paragraph')),
          ),
        ).toBe(1);
      }
      const sequence = (await repos.readState(artifactId))?.state.committedSequence ?? 0;
      armed = true;
      let work;
      if (operation === 'slides export') {
        work = app.inject({ method: 'GET', url: `${member}/export?format=html` });
      } else if (restoring) {
        work = app.inject({
          method: 'POST',
          url: `${member}/restore`,
          payload: { revisionId, idempotencyKey: 'test-restore' },
        });
      } else {
        work = push('append', 'added while storage was slow');
      }
      const response = work.then((result) => result);
      cleanup.push(() => resume.resolve(undefined));
      try {
        await Promise.race([
          started.promise,
          response.then((result) => {
            throw new Error(`The endpoint returned before opening storage: ${result.statusCode}.`);
          }),
        ]);
        expect(
          await sendRawWrite(
            client,
            messageYjsUpdate,
            richTextUpdate(type, new Y.XmlElement('paragraph')),
          ),
        ).toBe(1);
        expect((await repos.readState(artifactId))?.state.committedSequence).toBe(sequence + 1);
        if (!restoring || freezesSlots) {
          expect((await push('concurrent', 'committed first')).json()).toMatchObject({
            version: 2,
          });
          if (freezesSlots)
            expect((await repos.getFrozenGroup(artifactId))?.frozenSlots).toEqual([
              { slotName: 'metrics', version: 1 },
            ]);
          if (slowMethod === 'read' || freezesSlots)
            expect(
              await repos.readSlotVersion({ artifactId, slotName: 'metrics', version: 1 }),
            ).toBeDefined();
        }
      } finally {
        resume.resolve(undefined);
      }
      const result = await response;
      expect(result.statusCode, result.statusCode === 200 ? undefined : result.body).toBe(200);
      if (operation === 'slot append read' || operation === 'slot append stage') {
        expect(result.json()).toMatchObject({ version: 3, rowCount: 3 });
        expect(contentStore.deleteSealed).toHaveBeenCalledOnce();
        expect(contentStore.discard).not.toHaveBeenCalled();
      }
      if (restoring) expect((await repos.getSettings(artifactId))?.epoch).toBe(2);
    },
    12_000,
  );

  async function connect(
    server: Awaited<ReturnType<typeof open>>,
    input: Parameters<Awaited<ReturnType<typeof open>>['mint']>[0],
  ) {
    const client = peer(server.url, input.artifactId, server.mint(input));
    cleanup.push(client.close);
    await vi.waitFor(() => {
      expect(client.provider.synced).toBe(true);
      // The handshake sends a SyncStatus frame that a raw write could mistake for its own.
      expect(client.provider.hasUnsyncedChanges).toBe(false);
    });
    return client;
  }

  const chart = {
    mark: 'bar',
    encoding: { x: { field: 'amount', type: 'quantitative' } },
  };

  function declare(artifactId: string, slotName: string) {
    return repos.declareSlot({
      artifactId,
      slotName,
      schema: { type: 'object', properties: { amount: { type: 'number' } } },
      mode: 'replace',
      rowCap: 20,
      retainVersions: 2,
    });
  }

  it.each(['map', 'sequence'] as const)(
    'rejects a disallowed dashboard chart in a raw Yjs %s update',
    async (root) => {
      const artifactId = await artifact('data');
      await declare(artifactId, 'metrics');
      const client = await connect(await open(), { artifactId });
      const doc = new Y.Doc();
      const tile = {
        type: 'chart',
        title: 'Chart',
        slot: 'metrics',
        spec: { ...chart, width: 800 },
      };
      try {
        if (root === 'map') doc.getMap('tiles').set('chart', tile);
        else doc.getArray('tiles').push([tile]);
        expect(await sendRawWrite(client, messageYjsUpdate, Y.encodeStateAsUpdate(doc))).toBe(-1);
        expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
      } finally {
        doc.destroy();
      }
    },
  );

  it('rejects an undefined dashboard tile value in a raw Yjs update', async () => {
    const artifactId = await artifact('data');
    const client = await connect(await open(), { artifactId });
    const doc = new Y.Doc();
    try {
      doc.getMap('tiles').set('missing', undefined);
      expect(await sendRawWrite(client, messageYjsUpdate, Y.encodeStateAsUpdate(doc))).toBe(-1);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
    } finally {
      doc.destroy();
    }
  });

  it.each(['doc', 'slides'] as const)(
    'rejects a disallowed raw Yjs chart in a %s',
    async (type) => {
      const artifactId = await artifact(type);
      await declare(artifactId, 'metrics');
      const server = await open();
      const client = await connect(server, { artifactId });
      const doc = new Y.Doc();
      try {
        const node = new Y.XmlElement('chart');
        node.setAttribute('slot', 'metrics');
        node.setAttribute('spec', chart as unknown as string);
        const root = doc.getXmlFragment('default');
        if (type === 'slides') {
          const slide = new Y.XmlElement('slide');
          slide.setAttribute('slideId', 'opening');
          slide.insert(0, [node]);
          root.insert(0, [slide]);
        } else root.insert(0, [node]);
        expect(await sendRawWrite(client, messageYjsUpdate, Y.encodeStateAsUpdate(doc))).toBe(1);

        node.setAttribute('spec', { ...chart, width: 800 } as unknown as string);
        const committed = await repos.readState(artifactId);
        expect(await sendRawWrite(client, messageYjsUpdate, Y.encodeStateAsUpdate(doc))).toBe(-1);
        expect((await repos.readState(artifactId))?.state.committedSequence).toBe(
          committed?.state.committedSequence,
        );
      } finally {
        doc.destroy();
      }
    },
  );

  it('sends visitors slot events only for referenced slots in committed state', async () => {
    const artifactId = await artifact('data');
    await declare(artifactId, 'private-slot');
    await declare(artifactId, 'metrics');
    const server = await open();
    const member = await connect(server, { artifactId });
    const visitor = await connect(server, { artifactId, permission: 'view' });
    const doc = new Y.Doc();
    try {
      doc
        .getMap('tiles')
        .set('chart', { type: 'chart', title: 'Chart', slot: 'metrics', spec: chart });
      expect(await sendRawWrite(member, messageYjsUpdate, Y.encodeStateAsUpdate(doc))).toBe(1);
      server.engine.slotChanged(artifactId, 'private-slot', 4);
      await server.engine.drain();
      server.engine.slotChanged(artifactId, 'metrics', 5);
      await vi.waitFor(() => {
        expect(member.messages).toContain('slot: private-slot v4');
        expect(visitor.messages).toContain('slot: metrics v5');
      });
      expect(visitor.messages).not.toContain('slot: private-slot v4');
    } finally {
      doc.destroy();
    }
  });

  it('converges while view peers remain invisible and editor identity is stamped', async () => {
    const artifactId = await artifact();
    const server = await open();
    const left = await connect(server, { artifactId, actorId: 'Mira' });
    const right = await connect(server, { artifactId, actorId: 'Avery' });
    const visitor = await connect(server, { artifactId, permission: 'view' });

    left.provider.awareness?.setLocalState({
      kind: 'agent',
      name: 'Avery',
      status: 'spoof',
      color: '#123456',
      user: { name: 'Avery', color: '#123456' },
    });
    right.provider.awareness?.setLocalState({ name: 'Avery' });
    visitor.provider.awareness?.setLocalState({ name: 'Invisible visitor' });
    await vi.waitFor(() =>
      expect(right.awareness()).toContainEqual({
        kind: 'human',
        name: 'Mira',
        user: { kind: 'human', name: 'Mira' },
      }),
    );
    left.document.getMap('doc').set('left', 7);
    right.document.getMap('doc').set('right', 9);
    visitor.document.getMap('doc').set('visitor-write', 'denied');
    await vi.waitFor(() => {
      expect(left.document.getMap('doc').toJSON()).toEqual({ block: 'start', left: 7, right: 9 });
      expect(right.document.getMap('doc').toJSON()).toEqual({ block: 'start', left: 7, right: 9 });
      expect(visitor.document.getMap('doc').get('right')).toBe(9);
      expect(left.awareness()).toContainEqual({
        kind: 'human',
        name: 'Avery',
        user: { kind: 'human', name: 'Avery' },
      });
      expect(left.awareness()).toHaveLength(2);
      expect(right.awareness()).toHaveLength(2);
    });
    const agent = await connect(server, { artifactId, actorId: 'Fixture Agent', agent: true });
    agent.provider.awareness?.setLocalState({
      kind: 'human',
      name: 'Avery',
      color: '#654321',
      user: { kind: 'human', name: 'Avery', color: '#654321' },
    });
    await vi.waitFor(() =>
      expect(right.awareness()).toContainEqual({
        kind: 'agent',
        name: 'Fixture Agent',
        user: { kind: 'agent', name: 'Fixture Agent' },
      }),
    );
    const stored = await repos.readState(artifactId);
    expect(stored?.state.committedSequence).toBe(2);
    expect(server.events.map(({ actorId }) => actorId).sort()).toEqual(['Avery', 'Mira']);
    await server.engine.compact({ artifactId, epoch: 1 });
    expect(await repos.readState(artifactId)).toMatchObject({
      state: { compactedThroughSequence: 2 },
      tail: [],
    });
  });

  it.each([
    'undeclared slot',
    'unknown row',
    'missing field',
    'valid range',
    'reversed range',
  ] as const)('rejects a raw sheet binding (%s) before committing it', async (kind) => {
    const artifactId = await artifact('sheet');
    await repos.declareSlot({
      artifactId,
      slotName: 'known',
      mode: 'replace',
      schema: { type: 'object' },
    });
    const server = await open();
    const client = await connect(server, { artifactId, agent: true });
    const candidate = new Y.Doc();
    try {
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(client.document));
      const model = sheetModel(candidate);
      const row = model.rows.get(kind === 'reversed range' ? 1 : 0);
      const column = model.columns.get(0);
      model.bindings.set(sheetCellId(row, column), {
        slot: kind === 'undeclared slot' ? 'missing' : 'known',
        rows:
          kind === 'reversed range'
            ? [row, model.rows.get(0)]
            : [kind === 'unknown row' ? crypto.randomUUID() : row],
        columns: [column],
        fields: kind === 'missing field' ? [] : ['amount'],
      });
      const update = Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(client.document));
      expect(await sendRawWrite(client, messageYjsUpdate, update)).toBe(-1);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
    } finally {
      candidate.destroy();
    }
  });

  it.each(['view', 'anonymous edit'] as const)(
    'rejects raw write frames from a %s peer',
    async (kind) => {
      const artifactId = await artifact();
      const server = await open();
      const editor = await connect(server, { artifactId });
      const viewer = await connect(server, {
        artifactId,
        permission: kind === 'view' ? 'view' : 'edit',
        anonymous: kind === 'anonymous edit',
      });
      const candidate = new Y.Doc();
      candidate.getMap('doc').set('unauthorized', true);
      const update = Y.encodeStateAsUpdate(candidate);
      candidate.destroy();
      expect(await sendRawWrite(viewer, messageYjsSyncStep2, update)).toBe(0);
      expect(await sendRawWrite(viewer, messageYjsUpdate, update)).toBe(0);
      editor.document.getMap('doc').set('allowed', true);
      await vi.waitFor(() => expect(viewer.document.getMap('doc').get('allowed')).toBe(true));
      expect(editor.document.getMap('doc').toJSON()).toEqual({ block: 'start', allowed: true });
      expect(viewer.document.getMap('doc').has('unauthorized')).toBe(false);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(1);
    },
  );

  it('bounds sustained frames per peer and caches settings across no-op updates', async () => {
    const artifactId = await artifact();
    const server = await open();
    const noisy = await connect(server, { artifactId });
    const normal = await connect(server, { artifactId });
    const before = server.settingsReads();
    for (let index = 0; index < 256; index++) {
      const status = await sendRawWrite(noisy, messageYjsUpdate, EMPTY_YJS_UPDATE);
      if (status === -1) break;
      expect(status).toBe(1);
    }
    expect(noisy.closeCodes).toHaveLength(1);
    expect(server.settingsReads()).toBe(before);
    normal.document.getMap('doc').set('normal', true);
    await vi.waitFor(() => expect(normal.messages).toContain('saved: 1'));
  });

  it('accepts keepalive replies', async () => {
    const artifactId = await artifact();
    const server = await open();
    const client = await connect(server, { artifactId });
    client.socket().send(Uint8Array.of(MessageType.Pong));
    expect(await sendRawWrite(client, messageYjsUpdate, EMPTY_YJS_UPDATE)).toBe(1);
    expect(client.closeCodes).toHaveLength(0);
  });

  it('closes a peer that requests a second full sync', async () => {
    const artifactId = await artifact();
    const server = await open();
    const client = await connect(server, { artifactId });
    client.provider.forceSync();
    await vi.waitFor(() => expect(client.closeCodes).toHaveLength(1));
  });

  it('charges awareness frames to the same connection budget', async () => {
    const artifactId = await artifact();
    const server = await open();
    const noisy = await connect(server, { artifactId });
    for (let index = 0; index < 100; index++) {
      expect(await sendRawWrite(noisy, messageYjsUpdate, EMPTY_YJS_UPDATE)).toBe(1);
    }
    const awareness = noisy.provider.awareness;
    if (awareness === null || awareness === undefined)
      throw new Error('The provider is missing awareness.');
    const encoded = encodeAwarenessUpdate(awareness, [noisy.document.clientID]);
    const encoder = encoding.createEncoder();
    encoding.writeVarString(encoder, noisy.provider.effectiveName);
    encoding.writeVarUint(encoder, MessageType.Awareness);
    encoding.writeVarUint8Array(encoder, encoded);
    const frame = encoding.toUint8Array(encoder);
    for (let index = 0; index < 64; index++) noisy.socket().send(frame);
    await vi.waitFor(() => expect(noisy.closeCodes).toHaveLength(1));
  });

  it('refreshes cached settings after a lock event', async () => {
    const artifactId = await artifact();
    const server = await open();
    const editor = await connect(server, { artifactId, agent: true });
    const before = server.settingsReads();
    await repos.setEditMode({ artifactId, epoch: 1, editMode: 'locked' });
    server.revocations.publish({ kind: 'locked', id: artifactId });
    expect(await sendRawWrite(editor, messageYjsUpdate, EMPTY_YJS_UPDATE)).toBe(1);
    expect(server.settingsReads()).toBe(before + 1);
    editor.document.getMap('doc').set('automation', true);
    await vi.waitFor(() => expect(editor.messages).toContain('saved: 1'));
  });

  it('evicts the room after a lost commit acknowledgement and reloads the committed edit', async () => {
    const artifactId = await artifact();
    let loseAck = true;
    const server = await open(async (stage) => {
      if (stage === 'after' && loseAck) {
        loseAck = false;
        throw new Error('Lost PostgreSQL acknowledgement');
      }
    });
    const editor = await connect(server, { artifactId });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    editor.document.getMap('doc').set('block', 'committed with no acknowledgement');
    await vi.waitFor(() => {
      expect(editor.closeCodes).toHaveLength(1);
      expect(viewer.closeCodes).toHaveLength(1);
    });
    expect(editor.messages).toEqual([]);
    expect(viewer.document.getMap('doc').get('block')).toBe('start');

    const fresh = await connect(server, { artifactId });
    expect(fresh.document.getMap('doc').get('block')).toBe('committed with no acknowledgement');
    fresh.document.getMap('doc').set('after', true);
    await vi.waitFor(() => expect(fresh.messages).toContain('saved: 2'));
  });

  it('waits for the committed update sink on app close', async () => {
    const artifactId = await artifact();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const server = await open(undefined, {
      async onCommittedUpdate() {
        entered.resolve(undefined);
        await release.promise;
      },
    });
    const editor = await connect(server, { artifactId });
    editor.document.getMap('doc').set('block', 'committed');
    await entered.promise;
    let closed = false;
    const closing = server.app.close().then(() => {
      closed = true;
      return undefined;
    });
    try {
      await vi.waitFor(() => expect(editor.closeCodes).toHaveLength(1));
      expect(closed).toBe(false);
    } finally {
      release.resolve(undefined);
      await closing;
    }
  });

  it('compacts periodically and replays the tail over the compacted state', async ({ signal }) => {
    const artifactId = await artifact();
    const key = { artifactId, epoch: 1 };
    const fixture = new Y.Doc();
    const updates: Uint8Array[] = [];
    fixture.on('update', (update: Uint8Array) => updates.push(update));
    for (let sequence = 1; sequence <= 63; sequence++) {
      fixture.getMap('doc').set('counter', sequence);
    }
    fixture.destroy();
    await repos.transaction(artifactId, async (transaction) => {
      for (const update of updates) await transaction.append({ ...key, actorId: 'owner', update });
    });

    const server = await open();
    const editor = await connect(server, { artifactId });
    expect(editor.document.getMap('doc').get('counter')).toBe(63);
    for (const sequence of [64, 65]) {
      const saved = once(editor.stateless, 'message', { signal });
      editor.document.getMap('doc').set('counter', sequence);
      await expect(saved).resolves.toMatchObject([{ detail: `saved: ${sequence}` }]);
    }
    expect(await repos.readState(artifactId)).toMatchObject({
      state: { compactedThroughSequence: 64, committedSequence: 65 },
      tail: [{ sequence: 65 }],
    });

    await server.app.close();
    const restarted = await open();
    const fresh = await connect(restarted, { artifactId, permission: 'view' });
    expect(fresh.document.getMap('doc').toJSON()).toEqual({ block: 'start', counter: 65 });
  });

  it('echoes the save ID only after the journal transaction commits', async () => {
    const artifactId = await artifact();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const server = await open(async (stage) => {
      if (stage === 'before') {
        entered.resolve(undefined);
        await release.promise;
      }
    });
    const editor = await connect(server, { artifactId });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const change = new Y.Doc();
    Y.applyUpdate(change, Y.encodeStateAsUpdate(editor.document));
    const before = Y.encodeStateVector(change);
    change.getMap('doc').set('block', 'committed');
    const update = Y.encodeStateAsUpdate(change, before);
    change.destroy();
    const sending = sendRawWrite(editor, messageYjsUpdate, update, 17);
    try {
      await entered.promise;
      expect(editor.messages).toEqual([]);
      expect(viewer.document.getMap('doc').get('block')).toBe('start');
      const rows = await sql.query(
        'select sequence from shelf_live_updates where artifact_id = $1',
        [artifactId],
      );
      expect(rows.rowCount).toBe(0);
    } finally {
      release.resolve(undefined);
    }
    expect(await sending).toBe(1);
    await vi.waitFor(() => expect(editor.messages).toEqual(['saved: 1/17']));
    expect((await repos.readState(artifactId))?.state.committedSequence).toBe(1);
  });

  async function kill(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
  }

  it.each([
    ['before', 'start', 0],
    ['after', 'survives', 1],
  ] as const)(
    'recovers the committed state after SIGKILL %s commit',
    async (stage, expected, sequence) => {
      const artifactId = await artifact();
      const child = fork(
        fileURLToPath(new URL('fixtures/live-yjs-server.mjs', import.meta.url)),
        [],
        {
          env: { ...process.env, TEST_YJS_DATABASE: url.href, TEST_YJS_CRASH_STAGE: stage },
        },
      );
      cleanup.push(() => kill(child));
      const [address] = await once(child, 'message');
      const response = await fetch(`${address}/test-ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ artifactId }),
      });
      const { ticket } = (await response.json()) as { ticket: string };
      const editor = peer(
        `${String(address).replace('http:', 'ws:')}/api/v1/live/connect`,
        artifactId,
        ticket,
      );
      cleanup.push(editor.close);
      await vi.waitFor(() => expect(editor.provider.synced).toBe(true));
      const reached = once(child, 'message');
      editor.document.getMap('doc').set('block', 'survives');
      const [observedStage] = await reached;
      expect(observedStage).toBe(stage);
      expect(editor.messages).toEqual([]);
      await kill(child);

      const server = await open();
      const recovered = await connect(server, { artifactId });
      expect(recovered.document.getMap('doc').get('block')).toBe(expected);
      expect((await repos.readState(artifactId))?.state.committedSequence).toBe(sequence);
      const group = await repos.getOpenGroup(artifactId);
      if (sequence === 0) {
        expect(group).toBeUndefined();
      } else {
        expect(group).toMatchObject({ throughSequence: sequence });
        if (group === undefined) throw new Error('The committed edit group is missing.');
        expect(await repos.listSteps(group.groupId)).toMatchObject([
          { actorId: 'owner', firstSequence: sequence },
        ]);
      }
    },
    10_000,
  );

  it('rejects a stale epoch at the write lock and evicts the room', async () => {
    const artifactId = await artifact();
    const server = await open();
    const old = await connect(server, { artifactId });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const restored = new Y.Doc();
    restored.getMap('doc').set('block', 'restored');
    const epoch = await repos.bumpEpoch({
      artifactId,
      epoch: 1,
      state: Y.encodeStateAsUpdate(restored),
    });
    restored.destroy();
    old.document.getMap('doc').set('block', 'stale');
    await vi.waitFor(() => expect(old.provider.isAuthenticated).toBe(false));
    expect(old.messages).toEqual([]);
    await vi.waitFor(() => expect(viewer.closeCodes).toHaveLength(1));
    const fresh = await connect(server, { artifactId, epoch });
    expect(fresh.document.getMap('doc').get('block')).toBe('restored');
  });

  it('disconnects all old peers on a restore event', async () => {
    const artifactId = await artifact();
    const server = await open();
    const viewer = await connect(server, { artifactId, permission: 'view' });
    server.engine.epochChanged({ artifactId, epoch: 2 });
    await vi.waitFor(() => expect(viewer.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE));
  });

  it('releases seats when engine authentication rejects', async () => {
    const artifactId = await artifact();
    let reject = true;
    const server = await open(undefined, {
      getSettings: () => (reject ? Promise.resolve(undefined) : undefined),
    });
    for (let attempt = 0; attempt < 51; attempt++) {
      const client = peer(server.url, artifactId, server.mint({ artifactId }));
      try {
        await vi.waitFor(() => expect(client.closeCodes).toHaveLength(1), {
          interval: 5,
        });
      } finally {
        client.close();
      }
    }
    reject = false;
    await expect(
      server.engine.runAgentSession(agentInput(server, artifactId)),
    ).resolves.toMatchObject({
      committedProgress: 2,
    });
    expect(server.events).toHaveLength(1);
  });

  function agentInput(server: Awaited<ReturnType<typeof open>>, artifactId: string) {
    return {
      artifactId,
      actorId: 'agent',
      epoch: 1,
      idempotencyKey: 'job',
      requestHash: 'fixture',
      name: 'Release bot',
      status: 'Updating the summary',
      origin,
      loopbackUrl: server.url,
      mintTicket: async () => server.mint({ artifactId, actorId: 'agent', agent: true }),
      steps: [
        ['start', 'one two three'],
        ['one two three', 'one two three four five six'],
      ].map(([before, after]) => ({
        matches: (doc: Y.Doc) => doc.getMap('doc').get('block') === before,
        apply: (doc: Y.Doc) => doc.getMap('doc').set('block', after),
        cursor: (doc: Y.Doc) => {
          const anchor = Y.createRelativePositionFromTypeIndex(doc.getMap('doc'), 0);
          return { anchor, head: anchor };
        },
      })),
    };
  }

  it('times out a stalled transaction and reports the committed agent prefix', async () => {
    const artifactId = await artifact();
    const release = Promise.withResolvers<undefined>();
    const server = await open(undefined, {
      commitTimeoutMs: 250,
      pacing: 'auto',
      async recordUpdate(event: { sequence: number }) {
        if (event.sequence === 2) await release.promise;
      },
    });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const input = agentInput(server, artifactId);
    try {
      await expect(server.engine.runAgentSession(input)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
        committedProgress: 1,
      });
      expect(viewer.closeCodes).toHaveLength(1);
    } finally {
      release.resolve(undefined);
    }
    await server.engine.drain();
    const fresh = await connect(server, { artifactId });
    expect(fresh.document.getMap('doc').get('block')).toBe('one two three');
    await expect(server.engine.runAgentSession(input)).resolves.toMatchObject({
      status: 'complete',
      committedProgress: 2,
    });
  });

  it('reports persisted progress if the commit acknowledgement stalls', async () => {
    const artifactId = await artifact();
    const committed = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const commitTimeoutMs = 250;
    const server = await open(
      async (stage) => {
        if (stage === 'after') {
          committed.resolve(undefined);
          await release.promise;
        }
      },
      { commitTimeoutMs },
    );
    const input = agentInput(server, artifactId);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const operation = server.engine.runAgentSession(input);
      const rejected = expect(operation).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
        committedProgress: 2,
      });
      await Promise.race([committed.promise, rejected]);
      await vi.advanceTimersByTimeAsync(commitTimeoutMs);
      await rejected;
    } finally {
      release.resolve(undefined);
      vi.useRealTimers();
    }
    await expect(server.engine.runAgentSession(input)).resolves.toMatchObject({
      status: 'complete',
      committedProgress: 2,
    });
    expect((await repos.readState(artifactId))?.state.committedSequence).toBe(1);
  });

  it('conflicts on a later unpaced step without persisting a partial batch', async () => {
    const artifactId = await artifact();
    const server = await open();
    const input = agentInput(server, artifactId);
    input.steps[1].matches = (doc) => doc.getMap('doc').get('block') === 'changed by another actor';
    await expect(server.engine.runAgentSession(input)).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
      committedProgress: 0,
    });
    expect((await repos.readState(artifactId))?.state.committedSequence).toBe(0);
  });

  it('preserves the error code from a step that fails after the admission deadline', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const input = agentInput(server, artifactId);
    input.steps[0].matches = () => {
      throw new ShelfCoreError('INVALID_REQUEST', 'Invalid step', { retryable: false });
    };
    const first = await connect(server, { artifactId, permission: 'view' });
    const steps = Array.from({ length: 70 }, () => ({
      matches: () => true,
      apply() {},
    }));
    await expect(
      server.engine.runAgentSession({ ...input, steps: [...steps, input.steps[0]] }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', retryable: false });
    expect(first.document.getMap('doc').get('block')).toBe('start');
  }, 12_000);

  it('shows agent cursor before paced commits to an invisible viewer', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const operation = server.engine.runAgentSession(agentInput(server, artifactId));
    await vi.waitFor(() =>
      expect(viewer.awareness()).toContainEqual(
        expect.objectContaining({
          kind: 'agent',
          name: 'Release bot',
          status: 'Updating the summary',
          cursor: expect.objectContaining({ anchor: expect.objectContaining({ tname: 'doc' }) }),
        }),
      ),
    );
    expect(viewer.document.getMap('doc').get('block')).toBe('start');
    await expect(operation).resolves.toMatchObject({ status: 'complete', committedProgress: 2 });
    await vi.waitFor(() =>
      expect(viewer.document.getMap('doc').get('block')).toBe('one two three four five six'),
    );
    expect(server.events).toHaveLength(2);
    expect(server.events[1].at.getTime() - server.events[0].at.getTime()).toBeGreaterThanOrEqual(
      65,
    );
  });

  it('commits an unobserved session in one batch and replays the operation result', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const input = agentInput(server, artifactId);
    const checked: number[] = [];
    input.steps = input.steps.map((step, index) => ({
      ...step,
      matches(document: Y.Doc) {
        checked.push(index);
        return step.matches(document);
      },
    }));
    const operation = await server.engine.runAgentSession(input);
    expect(operation).toMatchObject({ status: 'complete', committedProgress: 2 });
    expect(checked).toEqual([0, 1]);
    expect(server.events).toHaveLength(1);
    expect(await server.engine.runAgentSession(input)).toEqual(operation);
    expect(server.events).toHaveLength(1);
  });

  it('commits separate steps without a viewer when pacing is set to always', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'always' });
    await expect(
      server.engine.runAgentSession(agentInput(server, artifactId)),
    ).resolves.toMatchObject({ status: 'complete', committedProgress: 2 });
    expect(server.events.map(({ sequence }) => sequence)).toEqual([1, 2]);
  });

  it('batches 800 logical steps for a public viewer within the pacing budget', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const input = agentInput(server, artifactId);
    const stepCount = 800;
    const steps = Array.from({ length: stepCount }, (_, index) => ({
      matches: (doc: Y.Doc) => (doc.getMap('doc').get('counter') ?? 0) === index,
      apply: (doc: Y.Doc) => doc.getMap('doc').set('counter', index + 1),
    }));
    const observed: number[] = [];
    viewer.document.getMap('doc').observe(() => {
      observed.push(Number(viewer.document.getMap('doc').get('counter')));
    });
    await expect(
      server.engine.runAgentSession({
        ...input,
        steps,
        signal: AbortSignal.timeout(9_000),
      }),
    ).resolves.toMatchObject({ status: 'complete', committedProgress: stepCount });
    await vi.waitFor(() => expect(observed.at(-1)).toBe(stepCount));
    expect(observed[0]).toBeGreaterThan(1);
    expect(observed[0]).toBeLessThan(stepCount);
    expect(server.events.length).toBeLessThanOrEqual(63);
  }, 12_000);

  it('reports a committed prefix on cancellation and resumes from that position', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const viewer = await connect(server, { artifactId, permission: 'view' });
    const input = agentInput(server, artifactId);
    const cancellation = new AbortController();
    viewer.document.on('update', () => {
      if (viewer.document.getMap('doc').get('block') === 'one two three') cancellation.abort();
    });

    await expect(
      server.engine.runAgentSession({ ...input, signal: cancellation.signal }),
    ).rejects.toMatchObject({
      code: 'REQUEST_CANCELLED',
      committedProgress: 1,
    });
    const interrupted = await repos.readState(artifactId);
    expect(interrupted?.state.committedSequence).toBe(1);
    await expect(server.engine.runAgentSession(input)).resolves.toMatchObject({
      status: 'complete',
      committedProgress: 2,
    });
    expect((await repos.readState(artifactId))?.state.committedSequence).toBe(2);
  });

  it.each(['conflict', 'cancellation'] as const)(
    'reports completed sheet operations after a mid-operation %s',
    async (interruption) => {
      const artifactId = await artifact('sheet', 'installation', 26);
      const cancellation = new AbortController();
      const changeLastCell = () =>
        setSheetCells(editor.document, model, new Map([[lastCell, { input: 'human edit' }]]));
      const server = await open(undefined, {
        pacing: 'always',
        onCommittedUpdate(event: { sequence: number }) {
          if (event.sequence !== 1) return;
          if (interruption === 'cancellation') cancellation.abort();
          else changeLastCell();
        },
      });
      const editor = await connect(server, { artifactId });
      const model = sheetModel(editor.document);
      const axes = sheetAxes(model);
      const [row, column] = [axes.rows[25], axes.columns[0]];
      if (row === undefined || column === undefined) throw new Error('Missing sheet axes');
      const lastCell = sheetCellId(row, column);
      const adapter = createSheetAdapter({
        repositories: repos,
        contentReader: { read: vi.fn() },
        runAgentSession: server.engine.runAgentSession,
        origin,
        loopbackUrl: () => server.url,
      });
      const settings = await repos.getSettings(artifactId);
      if (!settings) throw new Error('Missing sheet settings');
      const context = {
        settings,
        actorId: 'agent',
        authority: {
          kind: 'access-credential' as const,
          id: 'agent-token',
          installationId: 'installation',
          actorId: 'agent',
          isActive: async () => true,
        },
        signal: new AbortController().signal,
        actorName: async () => 'Release bot',
        mintTicket: async () => server.mint({ artifactId, actorId: 'agent', agent: true }),
      };
      const request = {
        liveType: 'sheet' as const,
        idempotencyKey: 'sheet-batch',
        operations: [
          {
            op: 'setCells' as const,
            cells: Array.from({ length: 26 }, (_, index) => ({
              cell: `A${index + 1}`,
              input: 'agent edit',
            })),
          },
        ],
      };
      const code = interruption === 'cancellation' ? 'REQUEST_CANCELLED' : 'LIVE_EDIT_CONFLICT';
      await expect(
        adapter.edit({ ...context, signal: cancellation.signal }, request),
      ).rejects.toMatchObject({
        code,
        committedProgress: 0,
      });
      if (interruption === 'conflict') {
        expect(model.cells.get(lastCell)?.input).toBe('human edit');
        await expect(adapter.edit(context, request)).rejects.toMatchObject({
          code,
          committedProgress: 0,
        });
      } else {
        expect((await repos.readState(artifactId))?.state.committedSequence).toBe(1);
        expect(model.cells.get(lastCell)).toBeUndefined();
        const result = await adapter.edit(context, request);
        expect(result).toMatchObject({ committedSequence: 2, committedProgress: 1 });
        await expect(adapter.edit(context, request)).resolves.toEqual(result);
        await vi.waitFor(() => expect(model.cells.get(lastCell)?.input).toBe('agent edit'));
      }
    },
  );

  it('stops a paced agent when an editor changes the same block', async () => {
    const artifactId = await artifact();
    const server = await open(undefined, { pacing: 'auto' });
    const editor = await connect(server, { artifactId });
    const input = agentInput(server, artifactId);
    const result = expect(server.engine.runAgentSession(input)).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
      committedProgress: 0,
    });
    await vi.waitFor(() =>
      expect(editor.awareness()).toContainEqual(
        expect.objectContaining({
          kind: 'agent',
          cursor: expect.any(Object),
        }),
      ),
    );
    editor.document.getMap('doc').set('block', 'human edit');
    await result;
    expect(editor.document.getMap('doc').get('block')).toBe('human edit');
    expect(server.events.map(({ actorId }) => actorId)).toEqual(['owner']);
    await expect(server.engine.runAgentSession(input)).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
      committedProgress: 0,
    });
  });
});
