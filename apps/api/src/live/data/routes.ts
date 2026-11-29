import {
  ErrorEnvelopeSchema,
  LiveSlotNameSchema,
  LiveSlotParamsSchema,
  LiveSlotRowSchema,
  OpaqueShareIdSchema,
  PublicShareCodeSchema,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  createShareResolutionService,
  ShareNotFoundError,
  type LiveRepositories,
  type LiveSlotVersion,
  type SealedContent,
} from '@shelf/core';
import { slotFields } from '@shelf/core/live/data';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../../app.js';
import { requestCancellationSignal } from '../../request-cancellation.js';
import { readViewerSessionCookie } from '../../routes/shares.js';
import { invalidSlot } from '../slots.js';

interface SlotQuery {
  version?: number;
}
interface MemberParams {
  id: string;
  slot: string;
}
interface ProtectedParams {
  shareId: string;
  slot: string;
}
interface PublicParams {
  selector: string;
  slot: string;
}

const querystring = Type.Object({
  version: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
});
const response = {
  200: Type.Object({
    slotName: LiveSlotNameSchema,
    fields: Type.Array(Type.String()),
    version: Type.Union([Type.Integer(), Type.Null()]),
    createdAt: Type.Union([Type.String(), Type.Null()]),
    rows: Type.Array(LiveSlotRowSchema),
  }),
  '4xx': ErrorEnvelopeSchema,
  '5xx': ErrorEnvelopeSchema,
};

async function readJson<T>(
  store: ShelfAppDependencies['contentReader'],
  content: SealedContent,
  signal: AbortSignal,
): Promise<T> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of await store.read(content, { signal })) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export function readSlotRows(
  version: LiveSlotVersion,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  signal: AbortSignal,
): Promise<import('@shelf/contracts').LiveSlotRow[]> {
  return 'inlineRows' in version.payload
    ? Promise.resolve(version.payload.inlineRows)
    : readJson(dependencies.contentReader, version.payload, signal);
}

async function workingSlot(
  repositories: LiveRepositories,
  dependencies: ShelfAppDependencies,
  artifactId: string,
  slotName: string,
  query: SlotQuery,
  signal: AbortSignal,
) {
  const key = { artifactId, slotName };
  const declaration = await repositories.getSlot(key);
  if (declaration === undefined)
    throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
  const version = await repositories.readSlotVersion({ ...key, ...query });
  if (query.version !== undefined && version === undefined) {
    throw invalidSlot('The slot version is unavailable.', 'version', 'is unknown');
  }
  return {
    slotName,
    fields: [...slotFields(declaration.schema)],
    version: version?.version ?? null,
    createdAt: version?.createdAt.toISOString() ?? null,
    rows: version === undefined ? [] : await readSlotRows(version, dependencies, signal),
  };
}

async function sealedSlot(
  repositories: LiveRepositories,
  dependencies: ShelfAppDependencies,
  artifactId: string,
  revisionId: string,
  slotName: string,
  query: SlotQuery,
  signal: AbortSignal,
) {
  const snapshot = await repositories.readLiveSnapshot(artifactId, revisionId);
  const index = snapshot?.entries.find((entry) => entry.path === 'slots.json');
  if (index?.kind !== 'file') throw new ShareNotFoundError();
  const slots = await readJson<
    { slotName: string; version: number; path: string; createdAt?: string }[]
  >(dependencies.contentReader, index.content, signal);
  const found = slots.find((entry) => entry.slotName === slotName);
  if (found === undefined || (query.version !== undefined && found.version !== query.version))
    throw new ShareNotFoundError();
  const file = snapshot?.entries.find((entry) => entry.path === found.path);
  if (file?.kind !== 'file') throw new ShareNotFoundError();
  const rows = await readJson<import('@shelf/contracts').LiveSlotRow[]>(
    dependencies.contentReader,
    file.content,
    signal,
  );
  return {
    slotName,
    fields: [...new Set(rows.flatMap(Object.keys))],
    version: found.version,
    createdAt: found.createdAt ?? null,
    rows,
  };
}

export function registerDataSlotRoutes(
  app: FastifyInstance,
  dependencies: ShelfAppDependencies,
  repositories: () => LiveRepositories,
  authorizeMember: (
    request: FastifyRequest<{ Params: MemberParams }>,
    reply: FastifyReply,
  ) => Promise<{ signal: AbortSignal }>,
): void {
  const resolve = createShareResolutionService({
    shares: dependencies.shareRepository,
    ...(dependencies.shareClock === undefined ? {} : { clock: dependencies.shareClock }),
  });
  const clock = dependencies.shareClock ?? (() => new Date());

  function protectedAuthority(request: FastifyRequest, shareId: string) {
    const token = readViewerSessionCookie(request, shareId);
    const session =
      token === undefined
        ? undefined
        : dependencies.viewerSessionTokenCodec.verify(token, { shareId, now: clock() });
    if (session === undefined) throw new ShareNotFoundError();
    return { type: 'protected-session' as const, shareId, sessionId: session.sessionId };
  }

  async function pinnedContent(
    liveType: 'data' | 'slides',
    authority: Parameters<typeof resolve>[0]['authority'],
    signal: AbortSignal,
  ) {
    const share = await resolve({ authority, signal });
    if (share.target.mode !== 'pinned') throw new ShareNotFoundError();
    const repository = repositories();
    const { artifactId } = share.artifact;
    if ((await repository.getSettings(artifactId))?.liveType !== liveType)
      throw new ShareNotFoundError();
    const snapshot = await repository.readLiveSnapshot(artifactId, share.target.revisionId);
    const file = snapshot?.entries.find((entry) => entry.path === 'content.json');
    if (file?.kind !== 'file') throw new ShareNotFoundError();
    return readJson(dependencies.contentReader, file.content, signal);
  }

  function protect(reply: FastifyReply): void {
    void reply.header('Cache-Control', 'no-store');
  }

  async function visitor(
    authority: Parameters<typeof resolve>[0]['authority'],
    slot: string,
    query: SlotQuery,
    signal: AbortSignal,
  ) {
    const share = await resolve({ authority, signal });
    const repository = repositories();
    const { artifactId } = share.artifact;
    const liveType = (await repository.getSettings(artifactId))?.liveType;
    if (liveType !== 'data' && liveType !== 'slides' && liveType !== 'doc')
      throw new ShareNotFoundError();
    // Share visitors may read the current payload, or the exact payload sealed into their pin.
    if (share.target.mode === 'pinned') {
      return sealedSlot(
        repository,
        dependencies,
        artifactId,
        share.target.revisionId,
        slot,
        query,
        signal,
      );
    }
    const current = await workingSlot(repository, dependencies, artifactId, slot, {}, signal);
    if (query.version !== undefined && current.version !== query.version)
      throw new ShareNotFoundError();
    return current;
  }

  app.get<{ Params: MemberParams; Querystring: SlotQuery }>(
    '/api/v1/live/artifacts/:id/slots/:slot',
    {
      schema: {
        operationId: 'readLiveSlotV1',
        params: LiveSlotParamsSchema,
        querystring,
        response,
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      protect(reply);
      const { signal } = await authorizeMember(request, reply);
      const { id, slot } = request.params;
      const repository = repositories();
      const liveType = (await repository.getSettings(id))?.liveType;
      if (liveType !== 'data' && liveType !== 'slides' && liveType !== 'doc')
        throw new ArtifactNotFoundError();
      return workingSlot(repository, dependencies, id, slot, request.query, signal);
    },
  );

  app.get<{ Params: ProtectedParams; Querystring: SlotQuery }>(
    '/api/v1/public/shares/:shareId/live/slots/:slot',
    {
      schema: {
        operationId: 'readProtectedLiveSlotV1',
        params: Type.Object({ shareId: OpaqueShareIdSchema, slot: LiveSlotNameSchema }),
        querystring,
        response,
      },
    },
    async (request, reply) => {
      protect(reply);
      const { shareId, slot } = request.params;
      return visitor(
        protectedAuthority(request, shareId),
        slot,
        request.query,
        requestCancellationSignal(request, reply),
      );
    },
  );

  app.get<{ Params: PublicParams; Querystring: SlotQuery }>(
    '/api/v1/public/shares/by-selector/:selector/live/slots/:slot',
    {
      schema: {
        operationId: 'readPublicLiveSlotV1',
        params: Type.Object({ selector: PublicShareCodeSchema, slot: LiveSlotNameSchema }),
        querystring,
        response,
      },
    },
    async (request, reply) => {
      protect(reply);
      return visitor(
        { type: 'public', publicCode: request.params.selector },
        request.params.slot,
        request.query,
        requestCancellationSignal(request, reply),
      );
    },
  );
  const dashboard = Type.Object({
    tiles: Type.Record(Type.String(), Type.Unknown()),
    layout: Type.Record(Type.String(), Type.Unknown()),
  });
  app.get<{ Params: Omit<ProtectedParams, 'slot'> }>(
    '/api/v1/public/shares/:shareId/live/data',
    {
      schema: {
        operationId: 'readProtectedSealedDashboardV1',
        params: Type.Object({ shareId: OpaqueShareIdSchema }),
        response: { 200: dashboard, '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema },
      },
    },
    async (request, reply) => {
      protect(reply);
      return pinnedContent(
        'data',
        protectedAuthority(request, request.params.shareId),
        requestCancellationSignal(request, reply),
      );
    },
  );
  app.get<{ Params: Omit<PublicParams, 'slot'> }>(
    '/api/v1/public/shares/by-selector/:selector/live/data',
    {
      schema: {
        operationId: 'readPublicSealedDashboardV1',
        params: Type.Object({ selector: PublicShareCodeSchema }),
        response: { 200: dashboard, '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema },
      },
    },
    async (request, reply) => {
      protect(reply);
      return pinnedContent(
        'data',
        { type: 'public', publicCode: request.params.selector },
        requestCancellationSignal(request, reply),
      );
    },
  );

  const slides = Type.Object({ type: Type.Literal('doc'), content: Type.Array(Type.Unknown()) });
  app.get<{ Params: Omit<ProtectedParams, 'slot'> }>(
    '/api/v1/public/shares/:shareId/live/slides',
    {
      schema: {
        operationId: 'readProtectedSealedSlidesV1',
        params: Type.Object({ shareId: OpaqueShareIdSchema }),
        response: { 200: slides, '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema },
      },
    },
    async (request, reply) => {
      protect(reply);
      return pinnedContent(
        'slides',
        protectedAuthority(request, request.params.shareId),
        requestCancellationSignal(request, reply),
      );
    },
  );
  app.get<{ Params: Omit<PublicParams, 'slot'> }>(
    '/api/v1/public/shares/by-selector/:selector/live/slides',
    {
      schema: {
        operationId: 'readPublicSealedSlidesV1',
        params: Type.Object({ selector: PublicShareCodeSchema }),
        response: { 200: slides, '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema },
      },
    },
    async (request, reply) => {
      protect(reply);
      return pinnedContent(
        'slides',
        { type: 'public', publicCode: request.params.selector },
        requestCancellationSignal(request, reply),
      );
    },
  );
}
