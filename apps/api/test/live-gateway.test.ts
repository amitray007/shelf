import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Writable } from 'node:stream';

import type { DashboardAccessService, HumanAuth } from '@shelf/auth';
import type { LiveTicketRequest } from '@shelf/contracts';
import {
  type ArtifactDeletionRepository,
  AuthorizationDeniedError,
  createLiveTicketService,
  type LiveMemberAuthority,
  type LiveRepositories,
  type LiveSettings,
  type StoredShare,
} from '@shelf/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { MemoryRevisionRepository } from '../src/adapters/memory-revision-repository.js';
import { MemoryShareRepository } from '../src/adapters/memory-share-repository.js';
import { createShelfApp, type CreateShelfAppOptions } from '../src/app.js';
import { createLiveArtifactAccessReader } from '../src/live/access.js';
import { agentPeerHeaders } from '../src/live/engines/agent-peer.js';
import { createLiveEngineRegistry } from '../src/live/engines.js';
import { liveRevocationsFor } from '../src/live/revocations.js';
import { createArtifactRetentionCleanupScheduler } from '../src/server.js';
import { createHmacShareSecurityCodecs } from '../src/share-capability.js';

const origin = 'https://shelf.test';
const connectPath = '/api/v1/live/connect';
const ticketPath = '/api/v1/live/tickets';
const artifactId = 'art_0123456789abcdefghijkl';
const otherArtifactId = 'art_0123456789ABCDEFGHIJKL';
const otherShareId = 'shr_0123456789ABCDEFGHIJKL';
const shareId = 'shr_0123456789abcdefghijkl';
const selector = 'abcDEF012345';
const publicPath = `/api/v1/public/shares/by-selector/${selector}/live/tickets`;
const protectedPath = `/api/v1/public/shares/${shareId}/live/tickets`;
const scope = { installationId: 'installation', workspaceId: 'workspace' };
const owner = { installationId: scope.installationId, actorId: 'owner' };
const ticketRequest: LiveTicketRequest = { artifactId, engine: 'yjs', permission: 'edit' };
const visitorRequest = { engine: 'yjs', permission: 'view' };
const start = new Date('2026-11-29T00:00:00.000Z');
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function member(
  kind: LiveMemberAuthority['kind'],
  isActive = () => Promise.resolve(true),
): LiveMemberAuthority {
  return {
    ...owner,
    kind,
    id: kind === 'human-session' ? 'human-session' : 'crd_0123456789abcdefghijkl',
    isActive,
  };
}

async function fixture(
  trustProxy?: CreateShelfAppOptions['trustProxy'],
  logger?: CreateShelfAppOptions['logger'],
  preAuthConnectionLimit = 1,
  visitorTicketsPerMinute = 2,
) {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'shelf-live-gateway-'));
  cleanups.push(() => rm(stagingRoot, { recursive: true, force: true }));
  const revisions = new MemoryRevisionRepository();
  const shares = new MemoryShareRepository(revisions);
  const codecs = createHmacShareSecurityCodecs(Buffer.alloc(32, 42));
  let share: StoredShare = {
    ...scope,
    shareId,
    artifactId,
    accessType: 'public',
    publicCode: selector,
    target: { mode: 'latest' },
    commentPolicy: 'off',
    createdByActorId: owner.actorId,
    createdAt: start.toISOString(),
    expiresAt: null,
    maxSessions: null,
    sessionsUsed: 0,
    revokedAt: null,
    revokedByActorId: null,
  };
  vi.spyOn(shares, 'findShare').mockImplementation(async (id) =>
    id === shareId ? share : id === otherShareId ? { ...share, shareId: otherShareId } : undefined,
  );
  vi.spyOn(shares, 'findShareByPublicCode').mockImplementation(async (code) =>
    code === selector ? share : undefined,
  );
  vi.spyOn(shares, 'revokeShare').mockImplementation(async ({ revokedAt, revokedByActorId }) => {
    share = { ...share, revokedAt, revokedByActorId };
    return { status: 'revoked', result: share };
  });
  const dashboardAccess = {
    async revoke({ credentialId }: { credentialId: string }) {
      return { credentialId, revoked: true, alreadyRevoked: false };
    },
  } as DashboardAccessService;

  const engines = createLiveEngineRegistry();
  const installProbe = vi.fn<Parameters<typeof engines.register>[1]>((socket, claims) => {
    socket.send(claims.permission);
  });
  engines.register('yjs', installProbe);
  const boardProbe = vi.fn<Parameters<typeof engines.register>[1]>((socket, claims) => {
    socket.send(claims.engine);
  });
  engines.register('tldraw', boardProbe, ({ data, binary }) =>
    binary ? { artifactId: otherArtifactId, engine: 'tldraw', ticket: data.toString() } : undefined,
  );
  let active = true;
  let sessionActive = true;
  let checkMember = async () => sessionActive;
  const humanAuth: HumanAuth = {
    baseUrl: origin,
    bootstrapOwner() {
      throw new Error('Unexpected bootstrap');
    },
    async handle() {
      sessionActive = false;
      return new Response(null, { status: 200 });
    },
    async authenticate() {
      return undefined;
    },
    async authenticateSession() {
      return sessionActive
        ? { sessionId: 'human-session', userId: 'owner', expiresAt: new Date(+start + 60_000) }
        : undefined;
    },
    async revokeCurrentSession() {
      sessionActive = false;
    },
    async close() {
      return undefined;
    },
  };
  let settings: LiveSettings = {
    artifactId,
    epoch: 1,
    liveType: 'doc',
    engineVersion: 'test',
    editMode: 'open',
  };
  let isTrashed = false;
  const artifactDeletionRepository: ArtifactDeletionRepository = {
    async findArtifactForDeletion() {
      return {
        artifact: { ...scope, artifactId, kind: 'live', liveType: 'doc' } as never,
        deletedAt: null,
        recoverableUntil: null,
        deletionReason: null,
      };
    },
    async deleteArtifact({ deletedAt, recoverableUntil, reason }) {
      isTrashed = true;
      return { status: 'deleted', deletedAt, recoverableUntil, reason, revokedShareCount: 0 };
    },
    async recoverArtifact() {
      return { status: 'not-found' };
    },
  };
  const authorizer = {
    async authorize({ actorId, action }: { actorId: string; action: string }) {
      if (actorId === 'editor' && action === 'revision.read') throw new AuthorizationDeniedError();
      if (actorId === 'viewer' && action !== 'revision.read') throw new AuthorizationDeniedError();
    },
  };
  const identity = {
    async findArtifactIdentity(id: string) {
      if (isTrashed || ![artifactId, otherArtifactId].includes(id)) return undefined;
      return { artifactId: id, ...scope, kind: 'live' };
    },
  };
  vi.spyOn(revisions, 'findArtifactIdentity').mockImplementation(async (id) => {
    const found = await identity.findArtifactIdentity(id);
    return found === undefined ? undefined : { artifactId: id, ...scope };
  });
  const repositories = {
    async getSettings(id: string) {
      return id === otherArtifactId
        ? { ...settings, artifactId: id, liveType: 'board' as const }
        : settings;
    },
    async setEditMode({ editMode }: Pick<LiveSettings, 'editMode'>) {
      settings = { ...settings, editMode };
      return settings;
    },
    async transaction(_id: string, work: (repo: LiveRepositories) => unknown) {
      return work(repositories);
    },
  } as LiveRepositories;
  const app = await createShelfApp({
    ...(trustProxy === undefined ? {} : { trustProxy }),
    liveArtifacts: {
      persistence: {
        repositories,
        async create() {
          return settings;
        },
      },
    },
    ...(logger === undefined ? {} : { logger }),
    humanAuth,
    artifactDeletionRepository,
    stagingRoot,
    revisionRepository: revisions,
    shareRepository: shares,
    dashboardAccess,
    shareClock: () => new Date(),
    shareCapabilityCodec: codecs.capability,
    viewerSessionTokenCodec: codecs.viewerSession,
    authenticator: {
      async authenticate() {
        return { ...owner, authenticationMethod: 'human-session' };
      },
      async authenticateLive(request) {
        return request.headers.authorization === undefined
          ? member('human-session', () => checkMember())
          : {
              ...member('access-credential', async () => active),
              actorId:
                request.headers.authorization === 'Bearer viewer'
                  ? 'viewer'
                  : request.headers.authorization === 'Bearer editor'
                    ? 'editor'
                    : owner.actorId,
            };
      },
    },
    authorizer,
    live: {
      origin,
      engines,
      preAuthConnectionLimit,
      visitorTicketsPerMinute,
      sheetBindings: async () => ({ cells: [], heads: [] }),
      artifacts: createLiveArtifactAccessReader(identity, repositories, authorizer),
    },
  });
  cleanups.push(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    app,
    installProbe,
    boardProbe,
    changeShare(patch: Partial<StoredShare>) {
      share = { ...share, ...patch };
    },
    revokeCredentialElsewhere() {
      active = false;
    },
    moveEpoch() {
      settings = { ...settings, epoch: settings.epoch + 1 };
    },
    trash() {
      isTrashed = true;
    },
    checkHumanWith(check: () => Promise<boolean>) {
      checkMember = check;
    },
    cookie(expiresAt: Date, cookieShareId = shareId) {
      const token = codecs.viewerSession.issue({
        shareId,
        sessionId: '11111111-1111-4111-8111-111111111111',
        issuedAt: start.toISOString(),
        accessExpiresAt: expiresAt.toISOString(),
      });
      return `shelf_viewer_session_${cookieShareId}=${token}`;
    },
  };
}

async function connect(
  app: FastifyInstance,
  expectedOrigin: string | null = origin,
  headers: Record<string, string> = {},
) {
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing listener.');
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}${connectPath}`,
    expectedOrigin === null ? { headers } : { origin: expectedOrigin, headers },
  );
  await once(socket, 'open');
  return socket;
}

async function mintMember(app: FastifyInstance, accessCredential = false, permission = 'edit') {
  const response = await app.inject({
    method: 'POST',
    url: ticketPath,
    payload: { ...ticketRequest, permission },
    headers: accessCredential ? { authorization: 'Bearer fixture' } : {},
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ ticket: string }>().ticket;
}

function mintPublic(app: FastifyInstance) {
  return app.inject({ method: 'POST', url: publicPath, payload: visitorRequest });
}

async function joinAsVisitor(app: FastifyInstance, headers: Record<string, string>) {
  const { ticket } = (await mintPublic(app)).json<{ ticket: string }>();
  const socket = await connect(app, origin, headers);
  const joined = Promise.withResolvers<undefined>();
  socket.once('message', () => joined.resolve(undefined));
  socket.once('close', () => joined.reject(new Error('The gateway closed the socket.')));
  socket.send(JSON.stringify({ ...ticketRequest, ticket }));
  await joined.promise;
}

async function authenticateSocket(app: FastifyInstance, ticket: string, permission: string) {
  const socket = await connect(app);
  const result = once(socket, 'message');
  socket.send(JSON.stringify({ ...ticketRequest, ticket }));
  expect(String((await result)[0])).toBe(permission);
  return socket;
}

describe('live ticket service', () => {
  it('consumes once, rejects wrong bindings and expires at exactly 60 seconds', () => {
    let now = start.getTime();
    let sequence = 0;
    const service = createLiveTicketService({
      now: () => now,
      random: () => String(++sequence).padStart(43, '0'),
    });
    const claims = { ...ticketRequest, epoch: 1, authority: member('human-session') };
    function mint() {
      const result = service.mint(claims);
      expect(result).toBeDefined();
      return result?.ticket ?? '';
    }
    const proof = { ...ticketRequest, ticket: mint() };
    expect(service.consume(proof)).toEqual(claims);
    expect(service.consume(proof)).toBeUndefined();
    expect(
      service.consume({ ...proof, ticket: mint(), artifactId: otherArtifactId }),
    ).toBeUndefined();
    expect(service.consume({ ...proof, ticket: mint(), engine: 'tldraw' })).toBeUndefined();
    const almostExpired = mint();
    const expired = mint();
    now += 59_999;
    expect(service.consume({ ...proof, ticket: almostExpired })).toEqual(claims);
    now += 1;
    expect(service.consume({ ...proof, ticket: expired })).toBeUndefined();
  });
  it('caps outstanding tickets per authority and returns capacity on consumption and expiry', async () => {
    let now = start.getTime();
    let sequence = 0;
    const service = createLiveTicketService({
      now: () => now,
      random: () => String(++sequence).padStart(43, '0'),
    });
    const claims = { ...ticketRequest, epoch: 1, authority: member('human-session') };
    const minted = Array.from({ length: 20 }, () => service.mint(claims));
    expect(minted.every((result) => result !== undefined)).toBe(true);
    expect(service.mint(claims)).toBeUndefined();
    expect(service.mint({ ...claims, authority: member('access-credential') })).toBeDefined();
    const ticket = minted[0]?.ticket ?? '';
    const consume = async () => {
      await Promise.resolve();
      return service.consume({ ...ticketRequest, ticket });
    };
    const results = await Promise.all([consume(), consume()]);
    expect(results).toEqual([claims, undefined]);
    expect(service.mint(claims)).toBeDefined();
    now += 60_000;
    expect(service.mint(claims)).toBeDefined();
  });
});

describe('live gateway', () => {
  it.each([null, 'null', 'https://SHELF.TEST', 'https://shelf.test:444', `${origin}/`])(
    'rejects the %s Origin variant',
    async (badOrigin) => {
      const { app } = await fixture();
      await expect(connect(app, badOrigin)).rejects.toThrow('403');
    },
  );

  it('rejects a different Origin and applies the unauthenticated admission cap and timeout', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, installProbe } = await fixture();
    await expect(connect(app, `${origin}.invalid`)).rejects.toThrow('403');
    const socket = await connect(app);
    const closed = once(socket, 'close');
    await expect(connect(app)).rejects.toThrow('503');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(socket.readyState).toBe(socket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    await closed;
    expect(installProbe).not.toHaveBeenCalled();
    await authenticateSocket(app, await mintMember(app), 'edit');
  });

  it.each(['oversized', 'binary', 'invalid JSON'])('rejects an %s first message', async (kind) => {
    const { app, installProbe } = await fixture();
    const ticket = await mintMember(app);
    const proof = { ...ticketRequest, ticket };
    const frame =
      kind === 'binary'
        ? Buffer.from(JSON.stringify(proof))
        : kind === 'invalid JSON'
          ? '{'
          : JSON.stringify(proof) + ' '.repeat(4096);
    const socket = await connect(app);
    const closed = once(socket, 'close');
    socket.send(frame);
    await closed;
    expect(installProbe).not.toHaveBeenCalled();
    await authenticateSocket(app, ticket, 'edit');
  });

  it('caps unauthenticated sockets per visitor and always admits its own agents', async () => {
    const { app } = await fixture(true, undefined, 8);
    const from = (ip: string) => connect(app, origin, { 'x-forwarded-for': ip });
    await from('203.0.113.1');
    await from('203.0.113.1');
    await expect(from('203.0.113.1')).rejects.toThrow('503');
    for (const ip of ['203.0.113.2', '203.0.113.3', '203.0.113.4']) {
      await from(ip);
      await from(ip);
    }
    await expect(from('203.0.113.5')).rejects.toThrow('503');
    await connect(app, origin, agentPeerHeaders);
  });

  it('caps unauthenticated sockets of a direct client', async () => {
    const { app } = await fixture(undefined, undefined, 8);
    await connect(app);
    await connect(app);
    await expect(connect(app)).rejects.toThrow('503');
  });

  it.each(['x-forwarded-for', 'forwarded'])(
    'applies only the global caps behind an undeclared proxy that sends %s',
    async (header) => {
      const { app } = await fixture(undefined, undefined, 8, 60);
      const headers = { [header]: '203.0.113.1' };
      for (let seat = 0; seat < 48; seat += 1) await joinAsVisitor(app, headers);
      await expect(joinAsVisitor(app, headers)).rejects.toThrow('closed');
      for (let socket = 0; socket < 8; socket += 1) await connect(app, origin, headers);
      await expect(connect(app, origin, headers)).rejects.toThrow('503');
    },
  );

  it.each([
    { client: 'direct', trustProxy: undefined, headers: {}, other: undefined },
    {
      client: 'proxied',
      trustProxy: true,
      headers: { 'x-forwarded-for': '203.0.113.1' },
      other: { 'x-forwarded-for': '203.0.113.2' },
    },
  ])('caps the guest seats of one $client visitor', async ({ trustProxy, headers, other }) => {
    const { app } = await fixture(trustProxy, undefined, 8, 60);
    for (let seat = 0; seat < 24; seat += 1) await joinAsVisitor(app, headers);
    await expect(joinAsVisitor(app, headers)).rejects.toThrow('closed');
    await (other === undefined
      ? authenticateSocket(app, await mintMember(app, true, 'view'), 'view')
      : joinAsVisitor(app, other));
  });

  it('requires read access for a credential edit ticket', async () => {
    const { app } = await fixture();
    const response = await app.inject({
      method: 'POST',
      url: ticketPath,
      payload: ticketRequest,
      headers: { authorization: 'Bearer editor' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('disconnects a second frame while authorizing the first', async () => {
    const { app, checkHumanWith, installProbe } = await fixture();
    const ticket = await mintMember(app);
    const checked = Promise.withResolvers<undefined>();
    const authorized = Promise.withResolvers<boolean>();
    checkHumanWith(() => {
      checked.resolve(undefined);
      return authorized.promise;
    });
    const socket = await connect(app);
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ ...ticketRequest, ticket }));
    await checked.promise;
    socket.send('second');
    await closed;
    authorized.resolve(true);
    checkHumanWith(async () => true);
    await authenticateSocket(app, await mintMember(app), 'edit');
    expect(installProbe).toHaveBeenCalledOnce();
  });

  it('cancels an engine handler that throws and clears checks after disconnect', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, checkHumanWith, installProbe } = await fixture();
    const check = vi.fn(async () => true);
    checkHumanWith(check);
    installProbe.mockImplementationOnce(() => {
      throw new Error('engine failed');
    });
    const ticket = await mintMember(app);
    const socket = await connect(app);
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ ...ticketRequest, ticket }));
    await closed;
    expect(installProbe.mock.lastCall?.[2].aborted).toBe(true);
    check.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(check).not.toHaveBeenCalled();
    await authenticateSocket(app, await mintMember(app), 'edit');
  });

  it('lets only one of two racing sockets consume the ticket', async () => {
    const { app, installProbe } = await fixture(undefined, undefined, 8);
    const ticket = await mintMember(app);
    const [a, b] = await Promise.all([connect(app), connect(app)]);
    const results = [a, b].map((socket) =>
      Promise.race([
        once(socket, 'message').then(() => 'admitted'),
        once(socket, 'close').then(() => 'closed'),
      ]),
    );
    const frame = JSON.stringify({ ...ticketRequest, ticket });
    a.send(frame);
    b.send(frame);
    expect((await Promise.all(results)).toSorted()).toEqual(['admitted', 'closed']);
    expect(installProbe).toHaveBeenCalledOnce();
  });

  it('limits member minting even when no ticket remains outstanding', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const { app } = await fixture();
    for (let index = 0; index < 60; index += 1) {
      const socket = await authenticateSocket(app, await mintMember(app), 'edit');
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    }
    const request = { method: 'POST' as const, url: ticketPath, payload: ticketRequest };
    expect((await app.inject(request)).statusCode).toBe(429);
    expect(await mintMember(app, true)).toBeTruthy();
    vi.setSystemTime(new Date(+start + 60_000));
    expect((await app.inject(request)).statusCode).toBe(200);
  });

  it('accepts edit and view tickets and rejects a stale epoch at admission', async () => {
    const { app, moveEpoch } = await fixture();
    const view = await mintMember(app, false, 'view');
    await authenticateSocket(app, view, 'view');
    const ticket = await mintMember(app);
    moveEpoch();
    const socket = await connect(app);
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ ...ticketRequest, ticket }));
    await closed;
    await authenticateSocket(app, await mintMember(app), 'edit');
  });

  it('dispatches a native first frame only to its registered engine', async () => {
    const { app, installProbe, boardProbe } = await fixture();
    const response = await app.inject({
      method: 'POST',
      url: ticketPath,
      payload: { ...ticketRequest, artifactId: otherArtifactId, engine: 'tldraw' },
    });
    expect(response.statusCode).toBe(200);
    const { ticket } = response.json<{ ticket: string }>();
    const socket = await connect(app);
    const opened = once(socket, 'message');
    socket.send(Buffer.from(ticket));
    expect(String((await opened)[0])).toBe('tldraw');
    expect(installProbe).not.toHaveBeenCalled();
    expect(boardProbe.mock.lastCall?.[3]).toEqual({ binary: true, data: Buffer.from(ticket) });
  });

  it('reserves two of the fifty room seats for the owner', async () => {
    const { app, installProbe } = await fixture();
    let first: WebSocket | undefined;
    for (let seat = 0; seat < 48; seat += 1) {
      const viewer = await authenticateSocket(app, await mintMember(app, true, 'view'), 'view');
      first ??= viewer;
    }
    const visitorTicket = await mintMember(app, true, 'view');
    const visitor = await connect(app);
    const visitorClosed = once(visitor, 'close');
    visitor.send(JSON.stringify({ ...ticketRequest, ticket: visitorTicket }));
    await visitorClosed;
    await authenticateSocket(app, await mintMember(app), 'edit');
    await authenticateSocket(app, await mintMember(app, true), 'edit');
    const lastTicket = await mintMember(app);
    const last = await connect(app);
    const lastClosed = once(last, 'close');
    last.send(JSON.stringify({ ...ticketRequest, ticket: lastTicket }));
    await lastClosed;
    expect(installProbe).toHaveBeenCalledTimes(50);
    if (first === undefined) throw new Error('Missing first seat.');
    const released = once(first, 'close');
    first.close();
    await released;
    await authenticateSocket(app, await mintMember(app, true, 'view'), 'view');
    expect(installProbe).toHaveBeenCalledTimes(51);
  });

  it('rejects pinned visitors, rate-limits by-IP issuance and rejects visitor edits', async () => {
    const { app, changeShare } = await fixture();
    changeShare({ target: { mode: 'pinned', revisionId: 'rev_0123456789abcdefghijkl' } });
    expect((await mintPublic(app)).statusCode).toBe(404);
    changeShare({ target: { mode: 'latest' } });
    expect(
      (await app.inject({ method: 'POST', url: publicPath, payload: ticketRequest })).statusCode,
    ).toBe(400);
    expect((await mintPublic(app)).statusCode).toBe(200);
    expect((await mintPublic(app)).statusCode).toBe(429);
  });

  it('balances outstanding Public tickets between client buckets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app } = await fixture(1, undefined, 1, 30);
    const mint = (client: string) =>
      app.inject({
        method: 'POST',
        url: publicPath,
        headers: { 'x-forwarded-for': client },
        payload: visitorRequest,
      });
    for (let index = 0; index < 20; index += 1)
      expect((await mint('192.0.2.19')).statusCode).toBe(200);
    expect((await mint('192.0.2.19')).statusCode).toBe(503);
    expect((await mint('192.0.2.20')).statusCode).toBe(200);
  });

  it('shares a visitor read limit between slot and sealed-content routes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { app } = await fixture(1);
    const base = `/api/v1/public/shares/by-selector/${selector}/live`;
    const read = (suffix: string, client = '192.0.2.19') =>
      app.inject({ url: `${base}/${suffix}`, headers: { 'x-forwarded-for': client } });
    for (let index = 0; index < 240; index += 1)
      expect((await read('slots/revenue')).statusCode).toBe(404);
    const limited = await read('data');
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect((await read('slides', '192.0.2.20')).statusCode).toBe(404);
  });

  it.each([
    {
      name: 'disabled',
      proxy: undefined,
      first: '192.0.2.19',
      second: '192.0.2.20',
      lastStatus: 429,
    },
    {
      name: 'untrusted',
      proxy: ['10.0.0.0/8'],
      first: '192.0.2.19',
      second: '192.0.2.20',
      lastStatus: 429,
    },
    {
      name: 'trusted CIDR',
      proxy: ['127.0.0.0/8'],
      first: '192.0.2.19',
      second: '192.0.2.20',
      lastStatus: 200,
    },
    {
      name: 'trusted hop, same IPv6 /64',
      proxy: 1,
      first: '2001:db8:1:2::3',
      second: '2001:db8:1:2:ffff::4',
      lastStatus: 429,
    },
    {
      name: 'trusted hop, another IPv6 /64',
      proxy: 1,
      first: '2001:db8:1:2::3',
      second: '2001:db8:1:3::4',
      lastStatus: 200,
    },
  ])(
    'limits by forwarding authority or network prefix ($name)',
    async ({ proxy, first, second, lastStatus }) => {
      const { app } = await fixture(proxy);
      const mint = (ip: string) =>
        app.inject({
          method: 'POST',
          url: publicPath,
          payload: visitorRequest,
          remoteAddress: '127.0.0.2',
          headers: { 'x-forwarded-for': `198.51.100.1, ${ip}` },
        });
      expect((await mint(first)).statusCode).toBe(200);
      expect((await mint(first)).statusCode).toBe(200);
      expect((await mint(second)).statusCode).toBe(lastStatus);
    },
  );

  it('admits new visitor addresses after the limiter reaches capacity', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const { app, changeShare } = await fixture(1);
    changeShare({ target: { mode: 'pinned', revisionId: 'rev_0123456789abcdefghijkl' } });
    const mint = (index: number) =>
      app.inject({
        method: 'POST',
        url: publicPath,
        payload: visitorRequest,
        remoteAddress: '127.0.0.2',
        headers: { 'x-forwarded-for': `2001:db8:${index.toString(16)}::1` },
      });
    for (let index = 0; index < 4096; index += 1) {
      const response = await mint(index);
      expect(response.statusCode).toBe(404);
    }
    expect((await mint(4096)).statusCode).toBe(404);
  }, 15_000);

  it.each(['sign-out', 'revoke-sessions'])('closes sessions on %s', async (route) => {
    const { app } = await fixture();
    const editor = await authenticateSocket(app, await mintMember(app), 'edit');
    const closed = once(editor, 'close');
    expect((await app.inject({ method: 'POST', url: `/api/auth/${route}` })).statusCode).toBe(200);
    await closed;
  });

  it('closes live sockets on Trash through the delete route', async () => {
    const { app } = await fixture();
    const editor = await authenticateSocket(app, await mintMember(app), 'edit');
    const closed = once(editor, 'close');
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/v1/artifacts/${artifactId}` })).statusCode,
    ).toBe(200);
    await closed;
  });

  it('rechecks live sockets when the retention scheduler moves an artifact to Trash', async () => {
    const { app, trash } = await fixture();
    const editor = await authenticateSocket(app, await mintMember(app), 'edit');
    const closed = once(editor, 'close');
    const cleanupLiveHistory = vi.fn(async () => undefined);
    const scheduler = createArtifactRetentionCleanupScheduler(
      {
        revisionRepository: {
          async trashDueArtifacts() {
            trash();
            return 1;
          },
          async purgeExpiredArtifacts() {
            return 0;
          },
          async listQueuedContentPurges() {
            return [];
          },
        },
      } as never,
      app.log,
      {
        cleanupLiveHistory,
        onTrash: () => liveRevocationsFor(app).publish({ kind: 'artifacts-changed' }),
      },
    );
    scheduler.start();
    try {
      await closed;
    } finally {
      await scheduler.stop();
    }
    expect(cleanupLiveHistory).toHaveBeenCalledOnce();
  });

  it('never writes the ticket or an engine error containing it into request logs', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    });
    const { app, installProbe } = await fixture(undefined, { level: 'info', stream });
    const ticket = await mintMember(app);
    installProbe.mockImplementationOnce(() => {
      throw new Error(ticket);
    });
    const socket = await connect(app);
    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ ...ticketRequest, ticket }));
    await closed;
    expect(chunks.join('')).toContain(ticketPath);
    expect(chunks.join('')).not.toContain(ticket);
  });

  it('requires an edit grant for agents and denies tickets after Trash', async () => {
    const { app, trash } = await fixture();
    const request = { method: 'POST' as const, url: ticketPath, payload: ticketRequest };
    expect(
      (await app.inject({ ...request, headers: { authorization: 'Bearer viewer' } })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          ...request,
          payload: { ...ticketRequest, permission: 'view' },
          headers: { authorization: 'Bearer viewer' },
        })
      ).statusCode,
    ).toBe(200);
    trash();
    expect((await app.inject(request)).statusCode).toBe(403);
    expect((await mintPublic(app)).statusCode).toBe(404);
  });

  it('rejects a share A cookie renamed to the share B cookie name', async () => {
    const { app, changeShare, cookie } = await fixture();
    changeShare({ accessType: 'protected', publicCode: null });
    const expiresAt = new Date(Date.now() + 120_000);
    const request = {
      method: 'POST' as const,
      payload: visitorRequest,
      headers: { cookie: cookie(expiresAt, otherShareId) },
      url: `/api/v1/public/shares/${otherShareId}/live/tickets`,
    };
    expect((await app.inject(request)).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          ...request,
          url: protectedPath,
          headers: { cookie: cookie(expiresAt) },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('rechecks a Protected socket after its share reaches its session budget', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, changeShare, cookie } = await fixture();
    changeShare({ accessType: 'protected', publicCode: null, maxSessions: 2, sessionsUsed: 1 });
    const response = await app.inject({
      method: 'POST',
      url: protectedPath,
      payload: visitorRequest,
      headers: { cookie: cookie(new Date(+start + 180_000)) },
    });
    expect(response.statusCode).toBe(200);
    const socket = await authenticateSocket(
      app,
      response.json<{ ticket: string }>().ticket,
      'view',
    );
    changeShare({ sessionsUsed: 2 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.readyState).toBe(socket.OPEN);
    changeShare({ revokedAt: new Date().toISOString() });
    const closed = once(socket, 'close');
    await vi.advanceTimersByTimeAsync(60_000);
    await closed;
    expect(Date.now()).toBeLessThan(+start + 180_000);
  });

  it('honors a Protected share-scoped cookie and disconnects at its authority deadline', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, changeShare, cookie } = await fixture();
    changeShare({ accessType: 'protected', publicCode: null, maxSessions: 1, sessionsUsed: 1 });
    const request = { method: 'POST' as const, url: protectedPath, payload: visitorRequest };
    expect((await app.inject(request)).statusCode).toBe(404);
    const result = await app.inject({
      ...request,
      headers: { cookie: cookie(new Date(+start + 2_000)) },
    });
    expect(result.statusCode).toBe(200);
    const socket = await authenticateSocket(app, result.json<{ ticket: string }>().ticket, 'view');
    const closed = once(socket, 'close');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(socket.readyState).toBe(socket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    await closed;
  });

  it('disconnects the revoked share and credential at the time their requests succeed', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, installProbe } = await fixture();
    const ticket = (await mintPublic(app)).json<{ ticket: string }>().ticket;
    const visitor = await authenticateSocket(app, ticket, 'view');
    const agent = await authenticateSocket(app, await mintMember(app, true), 'edit');
    const visitorClosed = once(visitor, 'close');
    const agentClosed = once(agent, 'close');
    const shareResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/workspaces/workspace/shares/${shareId}`,
    });
    expect(shareResponse.statusCode).toBe(200);
    await visitorClosed;
    expect(agent.readyState).toBe(agent.OPEN);
    const credentialResponse = await app.inject({
      method: 'DELETE',
      url: '/api/v1/access-credentials/crd_0123456789abcdefghijkl',
    });
    expect(credentialResponse.statusCode).toBe(200);
    await agentClosed;
    expect(Date.now()).toBe(+start);
    expect(installProbe.mock.calls.every((call) => call[2].aborted)).toBe(true);
  });

  it('only closes human edit sockets when an artifact is locked', async () => {
    const { app } = await fixture();
    const editor = await authenticateSocket(app, await mintMember(app), 'edit');
    const viewer = await authenticateSocket(app, await mintMember(app, false, 'view'), 'view');
    const agent = await authenticateSocket(app, await mintMember(app, true), 'edit');
    const closed = once(editor, 'close');
    const lock = await app.inject({
      method: 'POST',
      url: `/api/v1/live/artifacts/${artifactId}/edit-mode`,
      payload: { editMode: 'locked' },
    });
    expect(lock.statusCode).toBe(200);
    await closed;
    expect(viewer.readyState).toBe(viewer.OPEN);
    expect(agent.readyState).toBe(agent.OPEN);
    const response = await app.inject({ method: 'POST', url: ticketPath, payload: ticketRequest });
    expect(response.statusCode).toBe(403);
  });

  it('rechecks out-of-process authority changes within 60 seconds', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(start);
    const { app, revokeCredentialElsewhere } = await fixture();
    const agent = await authenticateSocket(app, await mintMember(app, true), 'edit');
    const closed = once(agent, 'close');
    revokeCredentialElsewhere();
    await vi.advanceTimersByTimeAsync(55_999);
    expect(agent.readyState).toBe(agent.OPEN);
    await vi.advanceTimersByTimeAsync(4_001);
    await closed;
    expect(Date.now() - +start).toBe(60_000);
  });
});

it('validates sheet binding identifiers and keeps refreshes off the visitor ticket budget', async () => {
  const { app } = await fixture();
  for (const url of [
    '/api/v1/live/artifacts/invalid/sheet-bindings',
    '/api/v1/public/shares/invalid/live/sheet-bindings',
    '/api/v1/public/shares/by-selector/invalid/live/sheet-bindings',
  ])
    expect((await app.inject({ url })).statusCode, url).toBe(400);
  const publicBindings = publicPath.replace('tickets', 'sheet-bindings');
  expect((await app.inject({ url: publicBindings })).statusCode).toBe(200);
  expect(
    (await app.inject({ url: protectedPath.replace('tickets', 'sheet-bindings') })).statusCode,
  ).toBe(404);
  const ticket = () => mintPublic(app);
  expect((await ticket()).statusCode).toBe(200);
  expect((await ticket()).statusCode).toBe(200);
  expect((await ticket()).statusCode).toBe(429);
  expect((await app.inject({ url: publicBindings })).statusCode).toBe(200);
  for (let i = 3; i < 240; i++) {
    expect((await app.inject({ url: publicBindings })).statusCode).toBe(200);
  }
  const limited = await app.inject({ url: publicBindings });
  expect(limited.statusCode).toBe(429);
  expect(limited.headers['retry-after']).toBe('60');
});
