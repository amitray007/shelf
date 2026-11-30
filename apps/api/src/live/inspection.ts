import {
  ErrorEnvelopeSchema,
  LiveArtifactParamsSchema,
  LiveShowResultSchema,
  LiveSlotParamsSchema,
  LiveSlotShowResultSchema,
  LiveSlotVersionsQuerySchema,
  LiveSlotVersionsResultSchema,
  LiveSlotsListResultSchema,
  type LiveSlotVersionsQuery,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  type LiveArtifactHeader,
  type LiveRepositories,
  type LiveSlotReadRepositories,
  type LiveSlotSummary,
} from '@shelf/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { invalidSlot, slotStatus } from './slots.js';

const base = '/api/v1/live/artifacts/:id';
const errors = { '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema };
const security = [{ bearerAuth: [] }, { cookieAuth: [] }];

export function slotCursor(scope: string[], ...position: number[]): string {
  return Buffer.from(JSON.stringify([...scope, ...position])).toString('base64url');
}

export function readSlotCursor(scope: string[], cursor: string, size: number): number[] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(value) && value.length === scope.length + size) {
      const position: unknown[] = value.slice(scope.length);
      if (
        scope.every((key, index) => key === value[index]) &&
        position.every(
          (item): item is number =>
            typeof item === 'number' && Number.isSafeInteger(item) && item > 0,
        )
      )
        return position;
    }
  } catch {
    // Return the same error for every malformed cursor.
  }
  throw invalidSlot('The slot page cursor is invalid.', 'cursor', 'does not match this slot read');
}

function describeSlot({ createdAt, ...slot }: LiveSlotSummary, now: number) {
  const { updatedAt, stale } = slotStatus(
    {
      slotName: slot.slotName,
      version: slot.latestVersion?.version ?? null,
      createdAt,
      staleAfter: slot.staleAfter,
    },
    now,
  );
  return { ...slot, updatedAt, stale };
}

interface ArtifactRequest {
  Params: { id: string };
}
interface SlotRequest extends ArtifactRequest {
  Params: { id: string; slot: string };
}

export function registerLiveInspectionRoutes(
  app: FastifyInstance,
  repositories: () => LiveRepositories,
  clock: () => Date,
  authorize: (request: FastifyRequest<ArtifactRequest>, reply: FastifyReply) => Promise<unknown>,
): void {
  async function inspect<Result>(
    request: FastifyRequest<ArtifactRequest>,
    reply: FastifyReply,
    select: (snapshot: LiveSlotReadRepositories, header: LiveArtifactHeader) => Promise<Result>,
  ): Promise<Result> {
    void reply.header('Cache-Control', 'no-store');
    await authorize(request, reply);
    return repositories().withSlotRead(
      async (snapshot) => {
        const header = await snapshot.getArtifactHeader(request.params.id);
        if (header === undefined) throw new ArtifactNotFoundError();
        return select(snapshot, header);
      },
      async (result) => result,
    );
  }

  app.get<ArtifactRequest>(
    base,
    {
      schema: {
        operationId: 'showLiveArtifactV1',
        params: LiveArtifactParamsSchema,
        response: { 200: LiveShowResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const artifactId = request.params.id;
      return inspect(request, reply, async (snapshot, header) => {
        const state = await snapshot.getSettings(artifactId);
        if (state === undefined) throw new ArtifactNotFoundError();
        const group = await snapshot.getOpenGroup(artifactId);
        const slots = await snapshot.listSlotSummaries(artifactId);
        const now = clock().getTime();
        return {
          apiVersion: 'v1',
          artifactId,
          kind: 'live',
          liveType: state.liveType,
          editMode: state.editMode,
          epoch: state.epoch,
          ...header,
          openGroup:
            group === undefined
              ? null
              : {
                  groupId: group.groupId,
                  openedAt: group.openedAt.toISOString(),
                  lastEditAt: group.lastEditAt.toISOString(),
                  ...(group.throughSequence === undefined
                    ? {}
                    : { throughSequence: group.throughSequence }),
                },
          slots: slots.map((slot) => describeSlot(slot, now)),
        };
      });
    },
  );

  app.get<ArtifactRequest>(
    `${base}/slots`,
    {
      schema: {
        operationId: 'listLiveSlotsV1',
        params: LiveArtifactParamsSchema,
        response: { 200: LiveSlotsListResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const artifactId = request.params.id;
      return inspect(request, reply, async (snapshot) => {
        const slots = await snapshot.listSlotSummaries(artifactId);
        const now = clock().getTime();
        return {
          apiVersion: 'v1',
          artifactId,
          items: slots.map((slot) => describeSlot(slot, now)),
        };
      });
    },
  );

  app.get<SlotRequest>(
    `${base}/slots/:slot/settings`,
    {
      schema: {
        operationId: 'showLiveSlotV1',
        params: LiveSlotParamsSchema,
        response: { 200: LiveSlotShowResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { id: artifactId, slot: slotName } = request.params;
      return inspect(request, reply, async (snapshot) => {
        const declaration = await snapshot.getSlot({ artifactId, slotName });
        const [summary] = await snapshot.listSlotSummaries(artifactId, slotName);
        if (declaration === undefined || summary === undefined)
          throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
        return {
          apiVersion: 'v1',
          artifactId,
          slot: { ...describeSlot(summary, clock().getTime()), schema: declaration.schema },
        };
      });
    },
  );

  app.get<SlotRequest & { Querystring: LiveSlotVersionsQuery }>(
    `${base}/slots/:slot/versions`,
    {
      schema: {
        operationId: 'listLiveSlotVersionsV1',
        params: LiveSlotParamsSchema,
        querystring: LiveSlotVersionsQuerySchema,
        response: { 200: LiveSlotVersionsResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { id: artifactId, slot: slotName } = request.params;
      const { limit = 20, cursor } = request.query;
      const scope = ['versions', artifactId, slotName];
      return inspect(request, reply, async (snapshot) => {
        const [slot] = await snapshot.listSlotSummaries(artifactId, slotName);
        if (slot === undefined)
          throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
        const before = cursor === undefined ? undefined : readSlotCursor(scope, cursor, 1)[0];
        const versions = await snapshot.listSlotVersions({
          artifactId,
          slotName,
          limit: limit + 1,
          ...(before === undefined ? {} : { before }),
        });
        const items = versions.slice(0, limit).map((item) => ({
          ...item,
          createdAt: item.createdAt.toISOString(),
        }));
        const last = items.at(-1);
        const { updatedAt, staleAfter, stale } = describeSlot(slot, clock().getTime());
        return {
          apiVersion: 'v1',
          artifactId,
          slotName,
          updatedAt,
          staleAfter,
          stale,
          items,
          nextCursor:
            versions.length > limit && last !== undefined ? slotCursor(scope, last.version) : null,
        };
      });
    },
  );
}
