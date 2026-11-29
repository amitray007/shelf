import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DashboardAccessService } from '@shelf/auth';
import type { LiveTicketRequest } from '@shelf/contracts';
import {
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
import { createLiveEngineRegistry } from '../src/live/engines.js';
import { createHmacShareSecurityCodecs } from '../src/share-capability.js';

const origin = 'https://shelf.test';
const connectPath = '/api/v1/live/connect';
const ticketPath = '/api/v1/live/tickets';
const artifactId = 'art_0123456789abcdefghijkl';
const otherArtifactId = 'art_0123456789ABCDEFGHIJKL';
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

async function fixture(trustProxy?: CreateShelfAppOptions['trustProxy']) {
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
    id === shareId ? share : undefined,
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
  let settings: LiveSettings = {
    artifactId,
    epoch: 1,
    liveType: 'doc',
    engineVersion: 'test',
    editMode: 'open',
  };
  let isTrashed = false;
  const authorizer = {
    async authorize({ actorId, action }: { actorId: string; action: string }) {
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
          ? member('human-session')
          : {
              ...member('access-credential', async () => active),
              actorId: request.headers.authorization === 'Bearer viewer' ? 'viewer' : owner.actorId,
            };
      },
    },
    authorizer,
    live: {
      origin,
      engines,
      preAuthConnectionLimit: 1,
      visitorTicketsPerMinute: 2,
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
    cookie(expiresAt: Date) {
      const token = codecs.viewerSession.issue({
        shareId,
        sessionId: '11111111-1111-4111-8111-111111111111',
        issuedAt: start.toISOString(),
        accessExpiresAt: expiresAt.toISOString(),
      });
      return `shelf_viewer_session_${shareId}=${token}`;
    },
  };
}

async function connect(app: FastifyInstance, expectedOrigin = origin) {
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing listener.');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}${connectPath}`, {
    origin: expectedOrigin,
  });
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
});

describe('live gateway', () => {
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
    for (let seat = 0; seat < 48; seat += 1) {
      await authenticateSocket(app, await mintMember(app, true), 'edit');
    }
    const visitorTicket = await mintMember(app, true);
    const visitor = await connect(app);
    const visitorClosed = once(visitor, 'close');
    visitor.send(JSON.stringify({ ...ticketRequest, ticket: visitorTicket }));
    await visitorClosed;
    await authenticateSocket(app, await mintMember(app), 'edit');
    await authenticateSocket(app, await mintMember(app), 'edit');
    const lastTicket = await mintMember(app);
    const last = await connect(app);
    const lastClosed = once(last, 'close');
    last.send(JSON.stringify({ ...ticketRequest, ticket: lastTicket }));
    await lastClosed;
    expect(installProbe).toHaveBeenCalledTimes(50);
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
