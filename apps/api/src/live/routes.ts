import { randomBytes } from 'node:crypto';

import {
  ErrorEnvelopeSchema,
  LiveArtifactParamsSchema,
  type LiveTicketRequest,
  LiveTicketRequestSchema,
  LiveTicketResponseSchema,
  type LiveVisitorTicketRequest,
  LiveVisitorTicketRequestSchema,
  OpaqueShareIdSchema,
  PublicShareCodeSchema,
} from '@shelf/contracts';
import {
  AuthorizationDeniedError,
  createLiveTicketService,
  type LiveArtifactAccessReader,
  type LiveMemberAuthority,
  type LiveAuthority,
  liveTicketAuthorityKey,
  ShareNotFoundError,
  ShelfCoreError,
} from '@shelf/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import ipaddr from 'ipaddr.js';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../app.js';
import { AuthenticationRequiredError } from '../plugins/errors.js';
import { requestCancellationSignal } from '../request-cancellation.js';
import { readViewerSessionCookie } from '../routes/shares.js';
import { createLiveAccessPolicy } from './access.js';
import type { LiveEngine } from './engines.js';
import { type LiveAdmissions, registerLiveGateway } from './gateway.js';
import type { readSheetBindings } from './sheets/content.js';
import { liveRevocationsFor } from './revocations.js';

export interface LiveRoutesOptions {
  origin: string;
  admissions?: LiveAdmissions;
  drain?: () => Promise<void>;
  engines: LiveEngine;
  artifacts: LiveArtifactAccessReader;
  preAuthConnectionLimit?: number;
  visitorTicketsPerMinute?: number;
  sheetBindings?: (artifactId: string, epoch: number) => ReturnType<typeof readSheetBindings>;
}

export type MintBoardAgentTicket = (
  artifactId: string,
  epoch: number,
  authority: LiveMemberAuthority,
  name: string,
) => Promise<string | undefined>;

const MEMBER_TICKETS_PER_MINUTE = 60;
const TICKET_WINDOW_MS = 60_000;
const MAX_LIMITER_KEYS = 4_096;
const MAX_TICKET_REQUEST_BYTES = 1_024;

function createTicketLimiter(limit: number, now: () => number) {
  const buckets = new Map<string, number>();
  let window = -1;
  return (key: string): boolean => {
    const currentWindow = Math.floor(now() / TICKET_WINDOW_MS);
    if (currentWindow !== window) {
      window = currentWindow;
      buckets.clear();
    }
    const count = buckets.get(key);
    if (count === undefined && buckets.size >= MAX_LIMITER_KEYS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    if ((count ?? 0) >= limit) return false;
    buckets.set(key, (count ?? 0) + 1);
    return true;
  };
}

function visitorBucket(ip: string, peer: string | undefined): string {
  const address = ipaddr.process(ipaddr.isValid(ip) ? ip : (peer ?? '0.0.0.0'));
  if (address instanceof ipaddr.IPv6) return address.toByteArray().slice(0, 8).join('.');
  return address.toString();
}

function validLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export async function registerLiveRoutes(
  app: FastifyInstance,
  dependencies: ShelfAppDependencies,
  options: LiveRoutesOptions,
) {
  const origin = new URL(options.origin);
  const preAuthConnectionLimit = options.preAuthConnectionLimit ?? 128;
  const visitorTicketsPerMinute = options.visitorTicketsPerMinute ?? 30;
  if (
    origin.origin !== options.origin ||
    (origin.protocol !== 'https:' && origin.protocol !== 'http:') ||
    !validLimit(preAuthConnectionLimit) ||
    !validLimit(visitorTicketsPerMinute)
  )
    throw new Error('Invalid Shelf live gateway configuration.');

  const clock = dependencies.shareClock ?? (() => new Date());
  const now = () => clock().getTime();
  const tickets = createLiveTicketService({
    now,
    random: () => randomBytes(32).toString('base64url'),
  });
  const policy = createLiveAccessPolicy(dependencies, options.artifacts);
  const allowVisitor = createTicketLimiter(visitorTicketsPerMinute, now);
  const allowMember = createTicketLimiter(MEMBER_TICKETS_PER_MINUTE, now);

  await registerLiveGateway(app, {
    origin: options.origin,
    ...(options.admissions === undefined ? {} : { admissions: options.admissions }),
    preAuthConnectionLimit,
    engines: options.engines,
    tickets,
    policy,
    revocations: liveRevocationsFor(app),
    ...(options.drain === undefined ? {} : { drain: options.drain }),
    now,
  });

  async function mint(
    input: LiveTicketRequest,
    authority: LiveAuthority,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const access = await policy.authorize(
      input,
      authority,
      requestCancellationSignal(request, reply),
    );
    if (access === undefined) {
      if ('shareId' in authority) throw new ShareNotFoundError();
      throw new AuthorizationDeniedError();
    }
    const { artifactId, engine, permission } = input;
    const result = tickets.mint({ artifactId, engine, permission, ...access, authority });
    if (result === undefined) {
      throw new ShelfCoreError(
        'SERVICE_UNAVAILABLE',
        'Live ticket capacity is temporarily unavailable.',
        {
          retryable: true,
        },
      );
    }
    return result;
  }

  function limitVisitor(request: FastifyRequest, reply: FastifyReply): boolean {
    if (allowVisitor(visitorBucket(request.ip, request.raw.socket.remoteAddress))) return true;
    rejectRateLimit(request, reply);
    return false;
  }

  function rejectRateLimit(request: FastifyRequest, reply: FastifyReply) {
    return reply
      .code(429)
      .header('Retry-After', '60')
      .send({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Too many live ticket requests.',
          retryable: true,
          requestId: request.id,
        },
      });
  }

  const response = {
    200: LiveTicketResponseSchema,
    '4xx': ErrorEnvelopeSchema,
    '5xx': ErrorEnvelopeSchema,
  };
  app.post<{ Body: LiveTicketRequest }>(
    '/api/v1/live/tickets',
    {
      bodyLimit: MAX_TICKET_REQUEST_BYTES,
      schema: {
        operationId: 'createLiveTicketV1',
        body: LiveTicketRequestSchema,
        response,
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      const authority = await dependencies.authenticator.authenticateLive?.(request);
      if (authority === undefined) throw new AuthenticationRequiredError();
      if (!allowMember(liveTicketAuthorityKey(authority))) return rejectRateLimit(request, reply);
      return mint(request.body, authority, request, reply);
    },
  );

  app.post<{ Body: LiveVisitorTicketRequest; Params: { shareId: string } }>(
    '/api/v1/public/shares/:shareId/live/tickets',
    {
      bodyLimit: MAX_TICKET_REQUEST_BYTES,
      schema: {
        operationId: 'createProtectedLiveTicketV1',
        params: Type.Object({ shareId: OpaqueShareIdSchema }),
        body: LiveVisitorTicketRequestSchema,
        response,
      },
    },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      if (!limitVisitor(request, reply)) return reply;
      const { shareId } = request.params;
      const token = readViewerSessionCookie(request, shareId);
      const session =
        token === undefined
          ? undefined
          : dependencies.viewerSessionTokenCodec.verify(token, { shareId, now: clock() });
      if (session === undefined) throw new ShareNotFoundError();
      const share = await dependencies.shareRepository.findShare(shareId);
      if (share === undefined) throw new ShareNotFoundError();
      return mint(
        { ...request.body, artifactId: share.artifactId },
        {
          kind: 'protected-session',
          shareId,
          sessionId: session.sessionId,
          expiresAt: Date.parse(session.accessExpiresAt),
        },
        request,
        reply,
      );
    },
  );

  app.post<{ Body: LiveVisitorTicketRequest; Params: { selector: string } }>(
    '/api/v1/public/shares/by-selector/:selector/live/tickets',
    {
      bodyLimit: MAX_TICKET_REQUEST_BYTES,
      schema: {
        operationId: 'createPublicLiveTicketV1',
        params: Type.Object({ selector: PublicShareCodeSchema }),
        body: LiveVisitorTicketRequestSchema,
        response,
      },
    },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      if (!limitVisitor(request, reply)) return reply;
      const { selector } = request.params;
      const share = await dependencies.shareRepository.findShareByPublicCode(selector);
      if (share === undefined) throw new ShareNotFoundError();
      return mint(
        { ...request.body, artifactId: share.artifactId },
        {
          kind: 'public',
          shareId: share.shareId,
          selector,
        },
        request,
        reply,
      );
    },
  );
  const sheetBindings = options.sheetBindings;
  if (sheetBindings !== undefined) {
    const bindings = async (
      artifactId: string,
      authority: LiveAuthority,
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      void reply.header('Cache-Control', 'no-store');
      const access = await policy.authorize(
        { artifactId, engine: 'yjs', permission: 'view' },
        authority,
        requestCancellationSignal(request, reply),
      );
      if (!access) throw new ShareNotFoundError();
      const cells = await sheetBindings(artifactId, access.epoch);
      if (!cells) throw new ShareNotFoundError();
      return { cells };
    };
    app.get<{ Params: { id: string } }>(
      '/api/v1/live/artifacts/:id/sheet-bindings',
      { schema: { hide: true, params: LiveArtifactParamsSchema } },
      async (request, reply) => {
        const authority = await dependencies.authenticator.authenticateLive?.(request);
        if (!authority) throw new AuthenticationRequiredError();
        return bindings(request.params.id, authority, request, reply);
      },
    );
    app.get<{ Params: { shareId: string } }>(
      '/api/v1/public/shares/:shareId/live/sheet-bindings',
      { schema: { hide: true, params: Type.Object({ shareId: OpaqueShareIdSchema }) } },
      async (request, reply) => {
        void reply.header('Cache-Control', 'no-store');
        if (!limitVisitor(request, reply)) return reply;
        const { shareId } = request.params;
        const cookie = readViewerSessionCookie(request, shareId);
        const session =
          cookie === undefined
            ? undefined
            : dependencies.viewerSessionTokenCodec.verify(cookie, { shareId, now: clock() });
        if (!session) throw new ShareNotFoundError();
        const share = await dependencies.shareRepository.findShare(shareId);
        if (!share) throw new ShareNotFoundError();
        return bindings(
          share.artifactId,
          {
            kind: 'protected-session',
            shareId,
            sessionId: session.sessionId,
            expiresAt: Date.parse(session.accessExpiresAt),
          },
          request,
          reply,
        );
      },
    );
    app.get<{ Params: { selector: string } }>(
      '/api/v1/public/shares/by-selector/:selector/live/sheet-bindings',
      { schema: { hide: true, params: Type.Object({ selector: PublicShareCodeSchema }) } },
      async (request, reply) => {
        void reply.header('Cache-Control', 'no-store');
        if (!limitVisitor(request, reply)) return reply;
        const { selector } = request.params;
        const share = await dependencies.shareRepository.findShareByPublicCode(selector);
        if (!share) throw new ShareNotFoundError();
        return bindings(
          share.artifactId,
          { kind: 'public', shareId: share.shareId, selector },
          request,
          reply,
        );
      },
    );
  }
  const mintBoardAgentTicket: MintBoardAgentTicket = async (artifactId, epoch, authority, name) => {
    const input = { artifactId, engine: 'tldraw', permission: 'edit' } as const;
    if (authority.kind !== 'access-credential') return undefined;
    const access = await policy.authorize(input, authority);
    if (access?.epoch !== epoch) return undefined;
    return tickets.mint({
      ...input,
      ...access,
      authority,
      agent: { actorId: authority.actorId, name: name.slice(0, 128) },
    })?.ticket;
  };
  return { mint, mintBoardAgentTicket };
}
