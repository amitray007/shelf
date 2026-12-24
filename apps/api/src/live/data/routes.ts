import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import {
  ErrorEnvelopeSchema,
  type LiveSealedSlotEntry,
  LiveSlotNameSchema,
  LiveSlotParamsSchema,
  LiveSlotReadResultSchema,
  LiveSlotRowsQuerySchema,
  LiveSlotRowsResultSchema,
  type LiveSlotRowsQuery,
  type LiveSlotStatus,
  OpaqueRevisionIdSchema,
  OpaqueShareIdSchema,
  PublicShareCodeSchema,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  createShareResolutionService,
  ShareNotFoundError,
  ShelfCoreError,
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
import { readSlotCursor, slotCursor } from '../inspection.js';
import { readSealedSheet } from '../sheets/content.js';
import { liveSlotCaptureLimiter } from '../slot-captures.js';
import { destroyStalledResponse } from '../stalled-writes.js';
import {
  invalidSlot,
  MAX_SLOT_BYTES,
  parseSlotRows,
  readLiveBytes,
  readLiveJson,
  slotStatus,
} from '../slots.js';
import { committedSlotNames } from '../snapshot.js';
import { liveVisitorReadLimiter, rejectLiveRateLimit } from '../visitor-limits.js';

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

const MAX_CONCURRENT_SLOT_DOWNLOADS = 8;

const querystring = Type.Object({
  version: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
});
const response = {
  200: LiveSlotReadResultSchema,
  304: Type.Null(),
  '4xx': ErrorEnvelopeSchema,
  '5xx': ErrorEnvelopeSchema,
};

type SlotBody = LiveSlotStatus & { createdAt: string | null };

function revalidate(reply: FastifyReply, identity: unknown[]): boolean {
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const tag = `"${hash}"`;
  reply.header('ETag', tag).header('Cache-Control', 'private, no-cache');
  return matchesEntityTag(reply.request.headers['if-none-match'], tag);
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
  now: number,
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
  if (
    visitorEpoch !== undefined &&
    query.version !== undefined &&
    version?.version !== query.version
  )
    throw new ShareNotFoundError();
  if (query.version !== undefined && version === undefined) {
    throw invalidSlot('The slot version is unavailable.', 'version', 'is unknown');
  }
  const status = slotStatus(
    {
      slotName,
      version: version?.version ?? null,
      createdAt: version?.createdAt ?? null,
      staleAfter: declaration.staleAfter,
    },
    now,
  );
  const body = { ...status, createdAt: status.updatedAt };
  const fields = [...slotFields(declaration.schema)];
  return {
    etagScope: [artifactId, visitorEpoch],
    body,
    fields,
    payload: version?.payload,
    rowCount: version?.rowCount ?? 0,
  };
}

function invalidPayload(): ShelfCoreError {
  return new ShelfCoreError('CONTENT_UNAVAILABLE', 'The slot payload is unavailable.', {
    retryable: true,
  });
}

async function captureWorkingSlot(
  { etagScope, body, fields, payload }: Awaited<ReturnType<typeof selectWorkingSlot>>,
  dependencies: ShelfAppDependencies,
  signal: AbortSignal,
  reply: FastifyReply,
) {
  const content = payload === undefined || 'inlineRows' in payload ? payload : payload.contentHash;
  if (revalidate(reply, ['working', ...etagScope, body, fields, content])) return undefined;
  if (payload === undefined || 'inlineRows' in payload)
    return { ...body, fields, rows: payload?.inlineRows ?? [] };
  if (payload.byteCount > MAX_SLOT_BYTES) throw invalidPayload();
  // The slot can be pruned as soon as the read transaction ends.
  const bytes = await readLiveBytes(dependencies.contentReader, payload, signal);
  return { ...body, fields, rows: bytes };
}

function sendWorkingSlot(
  reply: FastifyReply,
  captured: Awaited<ReturnType<typeof captureWorkingSlot>>,
  signal: AbortSignal,
) {
  if (captured === undefined) return reply.code(304).send();
  const { rows, ...body } = captured;
  if (!Buffer.isBuffer(rows)) return reply.send(captured);
  const prefix = JSON.stringify(body).slice(0, -1) + ',"rows":';
  return reply
    .type('application/json')
    .send(addAbortSignal(signal, Readable.from([prefix, rows, '}'])));
}

async function waitForDownload(reply: FastifyReply) {
  if (!reply.raw.writableFinished && !reply.raw.destroyed) {
    // Fastify considers a reply sent once end() is called, before its socket drains.
    await finished(reply.raw, { cleanup: true }).catch(() => undefined);
  }
}

function slotDownloadLimiter() {
  let active = 0;
  return async (reply: FastifyReply, send: () => PromiseLike<unknown>) => {
    if (active >= MAX_CONCURRENT_SLOT_DOWNLOADS)
      return rejectLiveRateLimit(reply, 'Too many live downloads are in progress.', 1);
    active += 1;
    destroyStalledResponse(reply);
    try {
      await send();
      await waitForDownload(reply);
      return reply;
    } finally {
      active -= 1;
    }
  };
}

function isChartLiveType(type: string | undefined): type is 'data' | 'slides' | 'doc' {
  return type === 'data' || type === 'slides' || type === 'doc';
}

async function isProjectedSlot(
  snapshot: LiveSlotReadRepositories,
  artifactId: string,
  slot: string,
) {
  const settings = await snapshot.getSettings(artifactId);
  if (!settings || !isChartLiveType(settings.liveType)) return undefined;
  const slots = await committedSlotNames(snapshot, { ...settings, liveType: settings.liveType });
  return slots?.has(slot) ? settings : undefined;
}

async function captureSealedSlot(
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
  const slots = await readLiveJson<LiveSealedSlotEntry[]>(
    dependencies.contentReader,
    index.content,
    signal,
  );
  const found = slots.find((entry) => entry.slotName === slotName);
  if (found === undefined || (query.version !== undefined && found.version !== query.version))
    throw new ShareNotFoundError();
  const file = snapshot?.entries.find((entry) => entry.path === found.path);
  if (file?.kind !== 'file') throw new ShareNotFoundError();
  const body = {
    slotName,
    version: found.version,
    createdAt: found.createdAt ?? null,
    updatedAt: found.createdAt ?? null,
    staleAfter: null,
    stale: false,
  };
  if (revalidate(reply, ['sealed', artifactId, revisionId, body, file.content.contentHash]))
    return undefined;
  return { body, rows: await dependencies.contentReader.read(file.content, { signal }) };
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
  const captureSlots = liveSlotCaptureLimiter(app);
  const visitorDownload = slotDownloadLimiter();
  const memberDownload = slotDownloadLimiter();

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
      const { revisionId } = share.target;
      if (!isChartLiveType((await repository.getSettings(artifactId))?.liveType))
        throw new ShareNotFoundError();
      const sealed = await captureSlots(() =>
        captureSealedSlot(
          repository,
          dependencies,
          artifactId,
          revisionId,
          slot,
          query,
          signal,
          reply,
        ),
      );
      if (sealed === undefined) return reply.code(304).send();
      return reply
        .type('application/json')
        .send(addAbortSignal(signal, Readable.from(streamSealedRows(sealed.body, sealed.rows))));
    }
    const captured = await captureSlots(() =>
      repository.withSlotRead(
        async (snapshot) => {
          const settings = await isProjectedSlot(snapshot, artifactId, slot);
          if (!settings) throw new ShareNotFoundError();
          return selectWorkingSlot(
            snapshot,
            artifactId,
            slot,
            query,
            clock().getTime(),
            settings.epoch,
          );
        },
        (selection) => captureWorkingSlot(selection, dependencies, signal, reply),
      ),
    );
    return sendWorkingSlot(reply, captured, signal);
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
      return memberDownload(reply, async () => {
        const captured = await captureSlots(() =>
          repository.withSlotRead(
            async (snapshot) => {
              if ((await snapshot.getSettings(id)) === undefined) throw new ArtifactNotFoundError();
              return selectWorkingSlot(snapshot, id, slot, request.query, clock().getTime());
            },
            (selection) => captureWorkingSlot(selection, dependencies, signal, reply),
          ),
        );
        return sendWorkingSlot(reply, captured, signal);
      });
    },
  );

  app.get<{ Params: MemberParams; Querystring: LiveSlotRowsQuery }>(
    '/api/v1/live/artifacts/:id/slots/:slot/rows',
    {
      schema: {
        operationId: 'listLiveSlotRowsV1',
        params: LiveSlotParamsSchema,
        querystring: LiveSlotRowsQuerySchema,
        response: {
          200: LiveSlotRowsResultSchema,
          '4xx': ErrorEnvelopeSchema,
          '5xx': ErrorEnvelopeSchema,
        },
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      protect(reply);
      const { signal } = await authorizeMember(request, reply);
      const { id: artifactId, slot } = request.params;
      const { version, limit = 100, cursor } = request.query;
      const scope = ['rows', artifactId, slot];
      const [pinnedVersion, offset = 0] =
        cursor === undefined ? [] : readSlotCursor(scope, cursor, 2);
      if (version !== undefined && pinnedVersion !== undefined && version !== pinnedVersion)
        throw invalidSlot(
          'The cursor points to a different slot version.',
          'cursor',
          'does not match version',
        );
      const targetVersion = pinnedVersion ?? version;
      return memberDownload(reply, async () => {
        const captured = await captureSlots(() =>
          repositories().withSlotRead(
            async (snapshot) => {
              if (!(await isProjectedSlot(snapshot, artifactId, slot)))
                throw invalidSlot(
                  'Raw rows are unavailable for this slot.',
                  'slot',
                  'is not exposed by the live projection',
                );
              return selectWorkingSlot(
                snapshot,
                artifactId,
                slot,
                targetVersion === undefined ? {} : { version: targetVersion },
                clock().getTime(),
              );
            },
            async ({ body, rowCount, payload }) => {
              if (payload === undefined || 'inlineRows' in payload)
                return { body, rowCount, rows: payload?.inlineRows ?? [] };
              if (payload.byteCount > MAX_SLOT_BYTES) throw invalidPayload();
              return {
                body,
                rowCount,
                rows: await readLiveBytes(dependencies.contentReader, payload, signal),
              };
            },
          ),
        );
        const rows = parseSlotRows(captured.rows).slice(offset, offset + limit);
        const next = offset + rows.length;
        return reply.send({
          apiVersion: 'v1',
          artifactId,
          ...captured.body,
          rowCount: captured.rowCount,
          rows,
          nextCursor:
            next < captured.rowCount && captured.body.version !== null
              ? slotCursor(scope, captured.body.version, next)
              : null,
        });
      });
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
      const signal = requestCancellationSignal(request, reply);
      const authority = protectedAuthority(request, shareId);
      return visitorDownload(reply, () => visitor(authority, slot, request.query, signal, reply));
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
      const signal = requestCancellationSignal(request, reply);
      return visitorDownload(reply, () =>
        visitor(
          { type: 'public', publicCode: request.params.selector },
          request.params.slot,
          request.query,
          signal,
          reply,
        ),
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

  async function sendSealedSheet(
    authorize: () => Parameters<typeof resolve>[0]['authority'],
    revisionId: string | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    protect(reply);
    if (!limitVisitor(request, reply)) return reply;
    const signal = requestCancellationSignal(request, reply);
    return visitorDownload(reply, async () => {
      const share = await resolve({
        authority: authorize(),
        signal,
        ...(revisionId === undefined ? {} : { revisionId }),
      });
      if (
        share.artifact.kind !== 'folder' ||
        share.artifact.liveType !== 'sheet' ||
        (share.target.mode !== 'pinned' && revisionId === undefined)
      )
        throw new ShareNotFoundError();
      return reply.send(
        await captureSlots(() =>
          readSealedSheet(repositories(), dependencies.contentReader, {
            artifactId: share.artifact.artifactId,
            revisionId: share.revision.revisionId,
            signal,
          }),
        ),
      );
    });
  }
  const sheetQuery = Type.Object({ revisionId: Type.Optional(OpaqueRevisionIdSchema) });
  app.get<{ Params: { shareId: string }; Querystring: { revisionId?: string } }>(
    '/api/v1/public/shares/:shareId/live/sheet',
    {
      schema: {
        hide: true,
        params: Type.Object({ shareId: OpaqueShareIdSchema }),
        querystring: sheetQuery,
      },
    },
    (request, reply) =>
      sendSealedSheet(
        () => protectedAuthority(request, request.params.shareId),
        request.query.revisionId,
        request,
        reply,
      ),
  );
  app.get<{ Params: { selector: string }; Querystring: { revisionId?: string } }>(
    '/api/v1/public/shares/by-selector/:selector/live/sheet',
    {
      schema: {
        hide: true,
        params: Type.Object({ selector: PublicShareCodeSchema }),
        querystring: sheetQuery,
      },
    },
    (request, reply) =>
      sendSealedSheet(
        () => ({ type: 'public', publicCode: request.params.selector }),
        request.query.revisionId,
        request,
        reply,
      ),
  );
}
