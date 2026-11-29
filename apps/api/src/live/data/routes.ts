import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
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
  type LiveSlotReadRepositories,
} from '@shelf/core';
import { slotFields } from '@shelf/core/live/data';
import { JSONParser, type ParsedElementInfo } from '@streamparser/json-node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../../app.js';
import { matchesEntityTag } from '../../content-delivery.js';
import { requestCancellationSignal } from '../../request-cancellation.js';
import { readViewerSessionCookie } from '../../routes/shares.js';
import { invalidSlot, readLiveJson } from '../slots.js';
import { committedSlotNames } from '../snapshot.js';
import { liveVisitorReadLimiter } from '../visitor-limits.js';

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
  304: Type.Null(),
  '4xx': ErrorEnvelopeSchema,
  '5xx': ErrorEnvelopeSchema,
};

interface SlotBody {
  slotName: string;
  version: number | null;
  createdAt: string | null;
}

function revalidate(reply: FastifyReply, identity: unknown[]): boolean {
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const tag = `"${hash}"`;
  reply.header('ETag', tag).header('Cache-Control', 'private, no-cache');
  if (!matchesEntityTag(reply.request.headers['if-none-match'], tag)) return false;
  void reply.code(304).send();
  return true;
}

async function* streamWorkingRows(
  body: SlotBody,
  fields: string[],
  rows: AsyncIterable<Uint8Array>,
) {
  yield JSON.stringify({ ...body, fields }).slice(0, -1) + ',"rows":';
  yield* rows;
  yield '}';
}

async function* streamSealedRows(body: SlotBody, rows: AsyncIterable<Uint8Array>) {
  yield JSON.stringify(body).slice(0, -1) + ',"rows":[';
  const fields = new Set<string>();
  let separator = '';
  const parser = new JSONParser({ paths: ['$.*'], keepStack: false, stringBufferSize: 64 * 1024 });
  const parsed: AsyncIterable<ParsedElementInfo> = Readable.from(rows).compose(parser);
  for await (const { value } of parsed) {
    for (const field of Object.keys(value as object)) fields.add(field);
    yield separator + JSON.stringify(value);
    separator = ',';
  }
  yield `],"fields":${JSON.stringify([...fields])}}`;
}

async function selectWorkingSlot(
  repositories: LiveSlotReadRepositories,
  artifactId: string,
  slotName: string,
  query: SlotQuery,
  visitorEpoch?: number,
) {
  const key = { artifactId, slotName };
  const declaration = await repositories.getSlot(key);
  if (declaration === undefined) {
    if (visitorEpoch !== undefined) throw new ShareNotFoundError();
    throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
  }
  const version = await repositories.readSlotVersion(
    visitorEpoch === undefined ? { ...key, ...query } : key,
  );
  if (visitorEpoch !== undefined && query.version !== undefined && version?.version !== query.version)
    throw new ShareNotFoundError();
  if (query.version !== undefined && version === undefined) {
    throw invalidSlot('The slot version is unavailable.', 'version', 'is unknown');
  }
  const body = {
    slotName,
    version: version?.version ?? null,
    createdAt: version?.createdAt.toISOString() ?? null,
  };
  const fields = [...slotFields(declaration.schema)];
  return { etagScope: [artifactId, visitorEpoch], body, fields, payload: version?.payload };
}

async function sendWorkingSlot(
  { etagScope, body, fields, payload }: Awaited<ReturnType<typeof selectWorkingSlot>>,
  dependencies: ShelfAppDependencies,
  signal: AbortSignal,
  reply: FastifyReply,
) {
  const content = payload === undefined || 'inlineRows' in payload ? payload : payload.contentHash;
  if (revalidate(reply, ['working', ...etagScope, body, fields, content])) return;
  if (payload === undefined || 'inlineRows' in payload)
    return { ...body, fields, rows: payload?.inlineRows ?? [] };
  const rows = await dependencies.contentReader.read(payload, { signal });
  const stream = addAbortSignal(signal, Readable.from(streamWorkingRows(body, fields, rows)));
  const consumed = finished(stream, { cleanup: true }).catch(() => undefined);
  void reply.type('application/json').send(stream);
  await consumed;
}

function isChartLiveType(type: string | undefined): type is 'data' | 'slides' | 'doc' {
  return type === 'data' || type === 'slides' || type === 'doc';
}

async function sealedSlot(
  repositories: LiveRepositories,
  dependencies: ShelfAppDependencies,
  artifactId: string,
  revisionId: string,
  slotName: string,
  query: SlotQuery,
  signal: AbortSignal,
  reply: FastifyReply,
) {
  const snapshot = await repositories.readLiveSnapshot(artifactId, revisionId);
  const index = snapshot?.entries.find((entry) => entry.path === 'slots.json');
  if (index?.kind !== 'file') throw new ShareNotFoundError();
  const slots = await readLiveJson<
    { slotName: string; version: number; path: string; createdAt?: string }[]
  >(dependencies.contentReader, index.content, signal);
  const found = slots.find((entry) => entry.slotName === slotName);
  if (found === undefined || (query.version !== undefined && found.version !== query.version))
    throw new ShareNotFoundError();
  const file = snapshot?.entries.find((entry) => entry.path === found.path);
  if (file?.kind !== 'file') throw new ShareNotFoundError();
  const body = {
    slotName,
    version: found.version,
    createdAt: found.createdAt ?? null,
  };
  if (revalidate(reply, ['sealed', artifactId, revisionId, body, file.content.contentHash]))
    return reply;
  const rows = await dependencies.contentReader.read(file.content, { signal });
  return reply.type('application/json').send(Readable.from(streamSealedRows(body, rows)));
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
  const limitVisitor = liveVisitorReadLimiter(app, clock);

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
    reply: FastifyReply,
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
    const bytes = await dependencies.contentReader.read(file.content, { signal });
    return reply
      .type('application/json')
      .header('Content-Length', file.content.byteCount)
      .send(Readable.from(bytes));
  }

  function protect(reply: FastifyReply): void {
    void reply.header('Cache-Control', 'no-store');
  }

  async function visitor(
    authority: Parameters<typeof resolve>[0]['authority'],
    slot: string,
    query: SlotQuery,
    signal: AbortSignal,
    reply: FastifyReply,
  ) {
    const share = await resolve({ authority, signal });
    const repository = repositories();
    const { artifactId } = share.artifact;
    // Share visitors may read the current payload, or the exact payload sealed into their pin.
    if (share.target.mode === 'pinned') {
      if (!isChartLiveType((await repository.getSettings(artifactId))?.liveType))
        throw new ShareNotFoundError();
      return sealedSlot(
        repository,
        dependencies,
        artifactId,
        share.target.revisionId,
        slot,
        query,
        signal,
        reply,
      );
    }
    return repository.withSlotRead(
      async (snapshot) => {
        const settings = await snapshot.getSettings(artifactId);
        if (!settings || !isChartLiveType(settings.liveType)) throw new ShareNotFoundError();
        const slots = await committedSlotNames(snapshot, {
          artifactId,
          epoch: settings.epoch,
          liveType: settings.liveType,
        });
        if (!slots?.has(slot)) throw new ShareNotFoundError();
        return selectWorkingSlot(snapshot, artifactId, slot, query, settings.epoch);
      },
      (selection) => sendWorkingSlot(selection, dependencies, signal, reply),
    );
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
      return repository.withSlotRead(
        async (snapshot) => {
          if (!isChartLiveType((await snapshot.getSettings(id))?.liveType))
            throw new ArtifactNotFoundError();
          return selectWorkingSlot(snapshot, id, slot, request.query);
        },
        (selection) => sendWorkingSlot(selection, dependencies, signal, reply),
      );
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
      if (!limitVisitor(request, reply)) return reply;
      const { shareId, slot } = request.params;
      return visitor(
        protectedAuthority(request, shareId),
        slot,
        request.query,
        requestCancellationSignal(request, reply),
        reply,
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
      if (!limitVisitor(request, reply)) return reply;
      return visitor(
        { type: 'public', publicCode: request.params.selector },
        request.params.slot,
        request.query,
        requestCancellationSignal(request, reply),
        reply,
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
      if (!limitVisitor(request, reply)) return reply;
      return pinnedContent(
        'data',
        protectedAuthority(request, request.params.shareId),
        requestCancellationSignal(request, reply),
        reply,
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
      if (!limitVisitor(request, reply)) return reply;
      return pinnedContent(
        'data',
        { type: 'public', publicCode: request.params.selector },
        requestCancellationSignal(request, reply),
        reply,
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
      if (!limitVisitor(request, reply)) return reply;
      return pinnedContent(
        'slides',
        protectedAuthority(request, request.params.shareId),
        requestCancellationSignal(request, reply),
        reply,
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
      if (!limitVisitor(request, reply)) return reply;
      return pinnedContent(
        'slides',
        { type: 'public', publicCode: request.params.selector },
        requestCancellationSignal(request, reply),
        reply,
      );
    },
  );
}
