import {
  ErrorEnvelopeSchema,
  LIVE_EDIT_OPERATION,
  LIVE_PUSH_OPERATION,
  LiveArtifactParamsSchema,
  LiveCheckpointResultSchema,
  LiveContentQuerySchema,
  LiveContentResultSchema,
  type LiveCreateRequest,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
  type LiveEditModeRequest,
  LiveEditModeRequestSchema,
  LiveEditModeResultSchema,
  LiveEditRequestSchema,
  LiveEditResultSchema,
  type LiveRestoreRequest,
  LiveRestoreRequestSchema,
  LiveRestoreResultSchema,
  LiveSlotParamsSchema,
  type LiveSlotPushRequest,
  LiveSlotPushRequestSchema,
  LiveSlotPushResultSchema,
  type LiveSlotSetRequest,
  LiveSlotSetRequestSchema,
  LiveSlotSetResultSchema,
  type LiveSlotRow,
  PUBLISH_OPERATION,
  READ_REVISION_OPERATION,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  AuthorizationDeniedError,
  type LiveEpoch,
  type LiveRestoreService,
  type LiveRepositories,
  type LiveSettings,
  type LiveSlotVersion,
  ShelfCoreError,
} from '@shelf/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { ShelfAppDependencies } from '../app.js';
import { authenticate, type AuthenticationContext } from '../authenticate.js';
import { requestCancellationSignal } from '../request-cancellation.js';
import { liveRevocationsFor } from './revocations.js';
import {
  invalidSlot,
  MAX_SLOT_BYTES,
  slotRequestHash,
  storeSlotPayload,
  validateSlotRows,
  validateSlotSettings,
} from './slots.js';

export interface LiveArtifactPersistence {
  repositories: LiveRepositories;
  create(input: LiveCreateRequest, actor: AuthenticationContext): Promise<LiveSettings>;
}

export interface LiveArtifactHttpOptions {
  persistence: LiveArtifactPersistence;
  restore?: LiveRestoreService;
  onEditModeChanged?: (artifactId: string) => void;
  checkpoint?: (input: LiveEpoch) => Promise<string | null>;
  boardEnabled?: boolean;
  sheetsEnabled?: boolean;
}

const base = '/api/v1/live/artifacts';
const errors = { '4xx': ErrorEnvelopeSchema, '5xx': ErrorEnvelopeSchema };
const security = [{ bearerAuth: [] }, { cookieAuth: [] }];

function unavailable(message: string): ShelfCoreError {
  return new ShelfCoreError('LIVE_TYPE_UNAVAILABLE', message, { retryable: false });
}

export function registerLiveArtifactRoutes(
  app: FastifyInstance,
  dependencies: ShelfAppDependencies,
  options?: LiveArtifactHttpOptions,
  documentOnly = false,
): void {
  const version = (artifactId: string) => ({ apiVersion: 'v1' as const, artifactId });

  function persistence() {
    if (options === undefined) throw unavailable('Live artifacts are unavailable.');
    return options.persistence;
  }

  async function authorize(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    action:
      | typeof LIVE_EDIT_OPERATION
      | typeof LIVE_PUSH_OPERATION
      | typeof READ_REVISION_OPERATION,
  ) {
    const actor = await authenticate(request, dependencies.authenticator);
    const artifact = await dependencies.revisionRepository.findArtifactIdentity(request.params.id);
    if (artifact === undefined || artifact.installationId !== actor.installationId) {
      throw new ArtifactNotFoundError();
    }
    const signal = requestCancellationSignal(request, reply);
    const scope = {
      installationId: actor.installationId,
      actorId: actor.actorId,
      workspaceId: artifact.workspaceId,
    };
    const required =
      actor.authenticationMethod === 'human-session' && action !== READ_REVISION_OPERATION
        ? PUBLISH_OPERATION
        : action;
    try {
      await dependencies.authorizer.authorize({ ...scope, action: required }, signal);
    } catch (error) {
      if (required !== LIVE_PUSH_OPERATION || !(error instanceof AuthorizationDeniedError)) {
        throw error;
      }
      await dependencies.authorizer.authorize({ ...scope, action: LIVE_EDIT_OPERATION }, signal);
    }
    return { actor, signal, artifact };
  }

  async function settings(artifactId: string, repositories: LiveRepositories) {
    const state = await repositories.getSettings(artifactId);
    if (state === undefined) throw new ArtifactNotFoundError();
    return state;
  }

  app.post<{ Body: LiveCreateRequest }>(
    base,
    {
      schema: {
        operationId: 'createLiveArtifactV1',
        body: LiveCreateRequestSchema,
        response: { 201: LiveCreateResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const actor = await authenticate(request, dependencies.authenticator);
      const input = request.body;
      await dependencies.authorizer.authorize(
        {
          installationId: actor.installationId,
          actorId: actor.actorId,
          workspaceId: input.workspaceId,
          action:
            actor.authenticationMethod === 'human-session'
              ? PUBLISH_OPERATION
              : LIVE_EDIT_OPERATION,
        },
        requestCancellationSignal(request, reply),
      );
      if (input.liveType === 'board' && options?.boardEnabled !== true)
        throw unavailable('Live boards require a tldraw license key.');
      if (input.liveType === 'sheet' && options?.sheetsEnabled !== true)
        throw unavailable('Live sheets are disabled.');
      if (input.importContent !== undefined)
        throw unavailable('Live imports require an engine adapter.');
      const names = new Set<string>();
      for (const slot of input.slots ?? []) {
        if (names.has(slot.slotName))
          throw invalidSlot('Slot names must be unique.', 'slots', 'contains a duplicate name');
        names.add(slot.slotName);
        validateSlotSettings(slot);
      }
      const state = await persistence().create(input, actor);
      return reply.code(201).send({
        ...version(state.artifactId),
        workspaceId: input.workspaceId,
        kind: 'live',
        liveType: state.liveType,
        editMode: state.editMode,
        epoch: state.epoch,
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    `${base}/:id/settings`,
    {
      schema: {
        operationId: 'getLiveSettingsV1',
        params: LiveArtifactParamsSchema,
        response: { 200: LiveCreateResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { artifact } = await authorize(request, reply, READ_REVISION_OPERATION);
      const state = await settings(request.params.id, persistence().repositories);
      return {
        ...version(state.artifactId),
        workspaceId: artifact.workspaceId,
        kind: 'live',
        liveType: state.liveType,
        editMode: state.editMode,
        epoch: state.epoch,
      };
    },
  );

  app.post<{ Params: { id: string }; Body: LiveEditModeRequest }>(
    `${base}/:id/edit-mode`,
    {
      schema: {
        operationId: 'setLiveEditModeV1',
        params: LiveArtifactParamsSchema,
        body: LiveEditModeRequestSchema,
        response: { 200: LiveEditModeResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      await authorize(request, reply, LIVE_EDIT_OPERATION);
      const artifactId = request.params.id;
      const editMode = request.body.editMode;
      const changed = await persistence().repositories.transaction(
        artifactId,
        async (repositories) => {
          const state = await settings(artifactId, repositories);
          if (state.editMode === editMode) return false;
          await repositories.setEditMode({ artifactId, epoch: state.epoch, editMode });
          return true;
        },
      );
      if (changed) {
        options?.onEditModeChanged?.(artifactId);
        if (editMode === 'locked')
          liveRevocationsFor(app).publish({ kind: 'locked', id: artifactId });
      }
      return { ...version(artifactId), editMode };
    },
  );

  app.put<{ Params: { id: string; slot: string }; Body: LiveSlotSetRequest }>(
    `${base}/:id/slots/:slot`,
    {
      schema: {
        operationId: 'setLiveSlotV1',
        params: LiveSlotParamsSchema,
        body: LiveSlotSetRequestSchema,
        response: { 200: LiveSlotSetResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { actor } = await authorize(request, reply, LIVE_EDIT_OPERATION);
      const { id: artifactId, slot: slotName } = request.params;
      const slot = await persistence().repositories.transaction(
        artifactId,
        async (repositories) => {
          if (
            actor.authenticationMethod === 'human-session' &&
            (await settings(artifactId, repositories)).editMode === 'locked'
          ) {
            throw new ShelfCoreError('LIVE_ARTIFACT_LOCKED', 'The live artifact is locked.', {
              retryable: false,
            });
          }
          validateSlotSettings(request.body);
          return repositories.declareSlot({ ...request.body, artifactId, slotName });
        },
      );
      const { artifactId: _id, ...declaration } = slot;
      return { ...version(artifactId), slot: declaration };
    },
  );

  app.post<{ Params: { id: string; slot: string }; Body: LiveSlotPushRequest }>(
    `${base}/:id/slots/:slot/versions`,
    {
      bodyLimit: MAX_SLOT_BYTES + 1024,
      schema: {
        operationId: 'pushLiveSlotVersionV1',
        params: LiveSlotParamsSchema,
        body: LiveSlotPushRequestSchema,
        response: { 200: LiveSlotPushResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { actor, signal } = await authorize(request, reply, LIVE_PUSH_OPERATION);
      const { id: artifactId, slot: slotName } = request.params;
      const { rows, idempotencyKey } = request.body;
      const store = persistence();
      const requestHash = slotRequestHash(rows);
      const key = { artifactId, slotName, actorId: actor.actorId, idempotencyKey };
      const result = await store.repositories.transaction(artifactId, async (repositories) => {
        const old = await repositories.findSlotPush({ ...key, requestHash });
        if (old !== undefined) {
          return { version: old, replayed: true };
        }

        const slot = await repositories.getSlot(key);
        if (slot === undefined)
          throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
        if (rows.length > slot.rowCap)
          throw invalidSlot('The slot row cap was exceeded.', 'rows', 'exceeds the slot row cap');
        const previous =
          slot.mode === 'append' ? await repositories.readSlotVersion(key) : undefined;
        const combined =
          previous === undefined
            ? rows
            : [...(await readRows(previous, dependencies, signal)), ...rows];
        if (combined.length > slot.rowCap)
          throw invalidSlot('The slot row cap was exceeded.', 'rows', 'exceeds the slot row cap');
        validateSlotRows(slot.schema, combined);
        const payload = await storeSlotPayload(dependencies.contentStore, combined, signal);
        return repositories.pushSlotVersion({
          ...key,
          requestHash,
          payload,
          rowCount: combined.length,
        });
      });
      return {
        ...version(artifactId),
        slotName,
        version: result.version.version,
        rowCount: result.version.rowCount,
        replayed: result.replayed,
      };
    },
  );

  app.post<{ Params: { id: string }; Body: LiveRestoreRequest }>(
    `${base}/:id/restore`,
    {
      schema: {
        operationId: 'restoreLiveArtifactV1',
        params: LiveArtifactParamsSchema,
        body: LiveRestoreRequestSchema,
        response: { 200: LiveRestoreResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const { actor } = await authorize(request, reply, LIVE_EDIT_OPERATION);
      const artifactId = request.params.id;
      const current = await settings(artifactId, persistence().repositories);
      if (options?.restore === undefined) throw unavailable('Live restore is unavailable.');
      return {
        ...version(artifactId),
        ...(await options.restore.restore({
          artifactId,
          epoch: current.epoch,
          actorId: actor.actorId,
          ...request.body,
        })),
      };
    },
  );
  if (documentOnly || options?.checkpoint !== undefined)
    registerEngineRouteSchemas(
      app,
      options?.checkpoint === undefined
        ? undefined
        : async (request, reply) => {
            await authorize(request, reply, LIVE_EDIT_OPERATION);
            const artifactId = request.params.id;
            const current = await settings(artifactId, persistence().repositories);
            return {
              ...version(artifactId),
              revisionId: (await options.checkpoint?.(current)) ?? null,
            };
          },
    );
}

async function readRows(
  version: LiveSlotVersion,
  dependencies: ShelfAppDependencies,
  signal: AbortSignal,
): Promise<LiveSlotRow[]> {
  if ('inlineRows' in version.payload) return version.payload.inlineRows;
  const stream = await dependencies.contentReader.read(version.payload, { signal });
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as LiveSlotRow[];
}

function registerEngineRouteSchemas(
  app: FastifyInstance,
  checkpoint?: (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => Promise<unknown>,
): void {
  function pending() {
    throw unavailable('The live engine route is unavailable.');
  }
  app.get(
    `${base}/:id/content`,
    {
      schema: {
        operationId: 'getLiveContentV1',
        params: LiveArtifactParamsSchema,
        querystring: LiveContentQuerySchema,
        response: { 200: LiveContentResultSchema, ...errors },
        security,
      },
    },
    pending,
  );
  app.post(
    `${base}/:id/edits`,
    {
      schema: {
        operationId: 'applyLiveEditsV1',
        params: LiveArtifactParamsSchema,
        body: LiveEditRequestSchema,
        response: { 200: LiveEditResultSchema, ...errors },
        security,
      },
    },
    pending,
  );
  app.post<{ Params: { id: string } }>(
    `${base}/:id/checkpoint`,
    {
      schema: {
        operationId: 'checkpointLiveArtifactV1',
        params: LiveArtifactParamsSchema,
        response: { 200: LiveCheckpointResultSchema, ...errors },
        security,
      },
    },
    checkpoint ?? pending,
  );
}
