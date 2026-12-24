import { randomBytes } from 'node:crypto';

import {
  ErrorEnvelopeSchema,
  LIVE_YJS_SAVE_IDS_HEADER,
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
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../app.js';
import { AuthenticationRequiredError } from '../plugins/errors.js';
import { requestCancellationSignal } from '../request-cancellation.js';
import { readViewerSessionCookie } from '../routes/shares.js';
import { createLiveAccessPolicy } from './access.js';
import type { LiveEngine } from './engines.js';
import { type LiveAdmissions, registerLiveGateway } from './gateway.js';
import type { readSheetBindings } from './sheets/content.js';
import { liveSlotCaptureLimiter } from './slot-captures.js';
import { slotStatus } from './slots.js';
import { liveRevocationsFor } from './revocations.js';
import {
  createLiveRequestLimiter,
  liveVisitorBucket,
  rejectLiveRateLimit,
} from './visitor-limits.js';

export interface LiveRoutesOptions {
  origin: string;
  admissions?: LiveAdmissions;
  drain?: () => Promise<void>;
  engines: LiveEngine;
  artifacts: LiveArtifactAccessReader;
  assertWritable?: (artifactId: string) => void;
  preAuthConnectionLimit?: number;
  visitorTicketsPerMinute?: number;
  boardAssetMaxBytes?: number;
  sheetBindings?: (
    artifactId: string,
    epoch: number,
    signal: AbortSignal,
  ) => ReturnType<typeof readSheetBindings>;
}

export type MintBoardAgentTicket = (
  artifactId: string,
  epoch: number,
  authority: LiveMemberAuthority,
  name: string,
) => Promise<string | undefined>;

const MEMBER_TICKETS_PER_MINUTE = 60;
const VISITOR_SHEET_REFRESHES_PER_MINUTE = 240;
const MAX_TICKET_REQUEST_BYTES = 1_024;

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
  const allowVisitor = createLiveRequestLimiter(visitorTicketsPerMinute, now);
  const allowMember = createLiveRequestLimiter(MEMBER_TICKETS_PER_MINUTE, now);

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
    if (permission === 'edit') options.assertWritable?.(artifactId);
    const result = tickets.mint(
      { artifactId, engine, permission, ...access, authority },
      authority.kind === 'public' ? liveVisitorBucket(request) : undefined,
    );
    if (result === undefined) {
      throw new ShelfCoreError(
        'SERVICE_UNAVAILABLE',
        'Live ticket capacity is temporarily unavailable.',
        {
          retryable: true,
        },
      );
    }
    if (engine === 'yjs' && permission === 'edit') void reply.header(LIVE_YJS_SAVE_IDS_HEADER, '1');
    return result;
  }

  function limitVisitor(request: FastifyRequest, reply: FastifyReply): boolean {
    if (allowVisitor(liveVisitorBucket(request))) return true;
    rejectRateLimit(reply);
    return false;
  }

  function rejectRateLimit(reply: FastifyReply) {
    return rejectLiveRateLimit(reply, 'Too many live ticket requests.');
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
      if (!allowMember(liveTicketAuthorityKey(authority))) return rejectRateLimit(reply);
      // An edit connection receives the whole document, so a credential must also hold revision.read.
      if (
        authority.kind === 'access-credential' &&
        request.body.permission === 'edit' &&
        (await policy.authorize({ ...request.body, permission: 'view' }, authority)) === undefined
      )
        throw new AuthorizationDeniedError();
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
    const allowRefresh = createLiveRequestLimiter(VISITOR_SHEET_REFRESHES_PER_MINUTE, now);
    const captureSlots = liveSlotCaptureLimiter(app);
    const limitRefresh = (request: FastifyRequest, reply: FastifyReply) => {
      if (allowRefresh(liveVisitorBucket(request))) return true;
      rejectLiveRateLimit(reply, 'Too many sheet binding refreshes.');
      return false;
    };
    const bindings = async (
      artifactId: string,
      authority: LiveAuthority,
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      void reply.header('Cache-Control', 'no-store');
      const signal = requestCancellationSignal(request, reply);
      const access = await policy.authorize(
        { artifactId, engine: 'yjs', permission: 'view' },
        authority,
        signal,
      );
      if (!access) throw new ShareNotFoundError();
      return captureSlots(async () => {
        const projection = await sheetBindings(artifactId, access.epoch, signal);
        if (!projection) throw new ShareNotFoundError();
        const readAt = now();
        return {
          cells: projection.cells,
          slots: projection.heads.map((head) => slotStatus(head, readAt)),
        };
      });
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
        if (!limitRefresh(request, reply)) return reply;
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
        if (!limitRefresh(request, reply)) return reply;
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
    options.assertWritable?.(artifactId);
    return tickets.mint({
      ...input,
      ...access,
      authority,
      agent: { actorId: authority.actorId, name: name.slice(0, 128) },
    })?.ticket;
  };
  return { mint, mintBoardAgentTicket };
}
