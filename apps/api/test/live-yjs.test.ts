import { type ChildProcess, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '@shelf/postgres';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

import {
  AuthFirstYjsProvider,
  YJS_EPOCH_CHANGED_CLOSE_CODE,
} from '../src/live/engines/yjs/provider.js';
import { openYjsTestServer } from './fixtures/live-yjs-server.mjs';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const origin = 'https://shelf.test';
const describePostgres = adminUrl === undefined ? describe.skip : describe;

function peer(url: string, artifactId: string, ticket: string) {
  const messages: string[] = [];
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
    onStateless: ({ payload }) => messages.push(payload),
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
    closeCodes,
    awareness: () => Array.from(provider.awareness?.getStates().values() ?? []),
    close() {
      provider.destroy();
      websocket.destroy();
      document.destroy();
    },
  };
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

  async function artifact() {
    const artifactId = `art_${randomBytes(16).toString('base64url')}`;
    await sql.query(
      "insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id) values ($1, 'live', 'Example', 'workspace', 'installation')",
      [artifactId],
    );
    const state = new Y.Doc();
    state.getMap('doc').set('block', 'start');
    await repos.initialize({
      artifactId,
      editMode: 'open',
      liveType: 'doc',
      engineVersion: '1',
      state: Y.encodeStateAsUpdate(state),
    });
    state.destroy();
    return artifactId;
  }

  async function open(hold?: (stage: string) => Promise<void>) {
    const server = await openYjsTestServer(database, hold);
    cleanup.push(() => server.app.close());
    return server;
  }

  async function connect(
    server: Awaited<ReturnType<typeof open>>,
    input: Parameters<Awaited<ReturnType<typeof open>>['mint']>[0],
  ) {
    const client = peer(server.url, input.artifactId, server.mint(input));
    cleanup.push(client.close);
    await vi.waitFor(() => expect(client.provider.synced).toBe(true));
    return client;
  }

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
      user: { name: 'Avery' },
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
    const stored = await repos.readState(artifactId);
    expect(stored?.state.committedSequence).toBe(2);
    expect(server.events.map(({ actorId }) => actorId).sort()).toEqual(['Avery', 'Mira']);
    await server.engine.compact({ artifactId, epoch: 1 });
    expect(await repos.readState(artifactId)).toMatchObject({
      state: { compactedThroughSequence: 2 },
      tail: [],
    });
  });

  it('compacts periodically and replays the tail over the compacted state', async () => {
    const artifactId = await artifact();
    const server = await open();
    const editor = await connect(server, { artifactId });
    for (let sequence = 1; sequence <= 65; sequence++) {
      editor.document.getMap('doc').set('counter', sequence);
    }
    await vi.waitFor(() => expect(editor.messages.at(-1)).toBe('saved: 65'));
    expect(await repos.readState(artifactId)).toMatchObject({
      state: { compactedThroughSequence: 64, committedSequence: 65 },
      tail: [{ sequence: 65 }],
    });

    const restarted = await open();
    const fresh = await connect(restarted, { artifactId, permission: 'view' });
    expect(fresh.document.getMap('doc').toJSON()).toEqual({ block: 'start', counter: 65 });
  });

  it('sends a saved marker only after the journal transaction commits', async () => {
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
    editor.document.getMap('doc').set('block', 'committed');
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
    await vi.waitFor(() => expect(editor.messages).toEqual(['saved: 1']));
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

  it('rejects a stale epoch at the write lock and disconnects clients on a restore event', async () => {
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
    server.engine.epochChanged({ artifactId, epoch });
    await vi.waitFor(() => expect(viewer.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE));
    const fresh = await connect(server, { artifactId, epoch });
    expect(fresh.document.getMap('doc').get('block')).toBe('restored');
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

  it('shows agent cursor before paced commits to an invisible viewer', async () => {
    const artifactId = await artifact();
    const server = await open();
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
    const server = await open();
    const input = agentInput(server, artifactId);
    const operation = await server.engine.runAgentSession(input);
    expect(operation).toMatchObject({ status: 'complete', committedProgress: 2 });
    expect(server.events).toHaveLength(1);
    expect(await server.engine.runAgentSession(input)).toEqual(operation);
    expect(server.events).toHaveLength(1);
  });

  it('reports a committed prefix on cancellation and resumes from that position', async () => {
    const artifactId = await artifact();
    const server = await open();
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

  it('stops a paced agent when an editor changes the same block', async () => {
    const artifactId = await artifact();
    const server = await open();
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
