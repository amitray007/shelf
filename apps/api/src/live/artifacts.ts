import {
  ErrorEnvelopeSchema,
  LIVE_CONTENT_RESPONSE_BYTES,
  LIVE_CREATE_BODY_BYTES,
  LIVE_EDIT_OPERATION,
  LIVE_PUSH_OPERATION,
  LiveArtifactParamsSchema,
  LiveCheckpointResultSchema,
  type LiveContentQuery,
  LiveContentQuerySchema,
  LiveContentResultSchema,
  type LiveCreateRequest,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
  type LiveEditModeRequest,
  LiveEditModeRequestSchema,
  LiveEditModeResultSchema,
  type LiveEditInput,
  LiveEditInputSchema,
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
  PUBLISH_OPERATION,
  READ_REVISION_OPERATION,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  AuthorizationDeniedError,
  type LiveEpoch,
  type LiveArtifactLifecycleHooks,
  type LiveRestoreService,
  type LiveRepositories,
  type LivePreparedImport,
  type LiveSettings,
  ShelfCoreError,
} from '@shelf/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import type { ShelfAppDependencies } from '../app.js';
import { authenticate, type AuthenticationContext } from '../authenticate.js';
import { requestCancellationSignal } from '../request-cancellation.js';
import { prepareImportedImages, type RichTextImageCapture } from './content/images.js';
import { importMarkdown } from './content/markdown.js';
import type { LiveContentRegistry } from './content/registry.js';
import { importSheet } from './sheets/import.js';
import type { registerLiveRoutes } from './routes.js';
import { registerDataSlotRoutes } from './data/routes.js';
import { registerLiveInspectionRoutes } from './inspection.js';
import { registerLiveExportRoute } from './export-route.js';
import { resolveShelfExportImage } from './export-images.js';
import { liveSlotCaptureLimiter } from './slot-captures.js';
import { liveRevocationsFor } from './revocations.js';
import {
  invalidSlot,
  MAX_SLOT_BYTES,
  pushLiveSlot,
  slotStatus,
  validateSlotSettings,
} from './slots.js';

export interface LiveArtifactPersistence {
  repositories: LiveRepositories;
  create(
    input: LiveCreateRequest,
    actor: AuthenticationContext,
    importedState?: Uint8Array,
    prepareImport?: () => Promise<LivePreparedImport | undefined>,
  ): Promise<LiveSettings>;
}

export interface LiveArtifactHttpOptions {
  persistence: LiveArtifactPersistence;
  restore?: LiveRestoreService;
  onEditModeChanged?: (artifactId: string) => void;
  content?: LiveContentRegistry;
  captureImages?: RichTextImageCapture;
  agentName?: (installationId: string, credentialId: string) => Promise<string | undefined>;
  onSlotChanged?: (artifactId: string, slotName: string, version?: number) => void;
  checkpoint?: (input: LiveEpoch) => Promise<string | null>;
  lifecycle?: LiveArtifactLifecycleHooks;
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
  mint?: Awaited<ReturnType<typeof registerLiveRoutes>>['mint'],
  origin?: string,
): void {
  const version = (artifactId: string) => ({ apiVersion: 'v1' as const, artifactId });
  const identities = new WeakMap<FastifyRequest, AuthenticationContext>();
  const captureSlots = liveSlotCaptureLimiter(app);
  const clock = dependencies.shareClock ?? (() => new Date());

  async function authenticateBeforeBody(request: FastifyRequest): Promise<void> {
    identities.set(request, await authenticate(request, dependencies.authenticator));
  }

  function requestActor(request: FastifyRequest) {
    return identities.get(request) ?? authenticate(request, dependencies.authenticator);
  }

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
    const actor = await requestActor(request);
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

  async function requireOpenForHuman(
    actor: AuthenticationContext,
    artifactId: string,
    repositories: LiveRepositories,
  ) {
    const current = await settings(artifactId, repositories);
    if (actor.authenticationMethod === 'human-session' && current.editMode === 'locked') {
      throw new ShelfCoreError('LIVE_ARTIFACT_LOCKED', 'The live artifact is locked.', {
        retryable: false,
      });
    }
    return current;
  }

  app.post<{ Body: LiveCreateRequest }>(
    base,
    {
      bodyLimit: LIVE_CREATE_BODY_BYTES,
      onRequest: authenticateBeforeBody,
      schema: {
        operationId: 'createLiveArtifactV1',
        body: LiveCreateRequestSchema,
        response: { 201: LiveCreateResultSchema, ...errors },
        security,
      },
    },
    async (request, reply) => {
      const actor = await requestActor(request);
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
      const imported = input.importContent;
      if (
        imported &&
        !(imported.format === 'markdown'
          ? input.liveType === 'doc' || input.liveType === 'slides'
          : input.liveType === 'sheet')
      )
        throw unavailable('This import format is unavailable for the selected live type.');
      const names = new Set<string>();
      for (const slot of input.slots ?? []) {
        if (names.has(slot.slotName))
          throw invalidSlot('Slot names must be unique.', 'slots', 'contains a duplicate name');
        names.add(slot.slotName);
        validateSlotSettings(slot);
      }
      const importedState =
        imported === undefined
          ? undefined
          : imported.format === 'markdown'
            ? importMarkdown(input.liveType === 'slides' ? 'slides' : 'doc', imported.content)
            : await importSheet(imported.format, imported.content);
      const capture = options?.captureImages;
      const kind = input.liveType;
      const prepareImport =
        importedState !== undefined &&
        capture !== undefined &&
        (kind === 'doc' || kind === 'slides')
          ? () =>
              prepareImportedImages(
                importedState,
                kind,
                capture,
                actor,
                requestCancellationSignal(request, reply),
              )
          : undefined;
      const state = await persistence().create(input, actor, importedState, prepareImport);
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

  registerLiveExportRoute(
    app,
    dependencies,
    () => persistence().repositories,
    async (request, reply) => {
      const { actor, signal } = await authorize(request, reply, READ_REVISION_OPERATION);
      return {
        signal,
        resolveImage: resolveShelfExportImage(
          dependencies,
          persistence().repositories,
          origin,
          actor,
          signal,
        ),
      };
    },
  );

  registerLiveInspectionRoutes(
    app,
    () => persistence().repositories,
    clock,
    (request, reply) => authorize(request, reply, READ_REVISION_OPERATION),
  );

  registerDataSlotRoutes(
    app,
    dependencies,
    () => persistence().repositories,
    (request, reply) => authorize(request, reply, READ_REVISION_OPERATION),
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
      const { slot, head } = await persistence().repositories.transaction(
        artifactId,
        async (repositories) => {
          await requireOpenForHuman(actor, artifactId, repositories);
          validateSlotSettings(request.body);
          const storedSlot = await repositories.declareSlot({
            ...request.body,
            artifactId,
            slotName,
          });
          const [current] = await repositories.listSlotHeads(artifactId, [slotName]);
          return { slot: storedSlot, head: current };
        },
      );
      if (request.body.staleAfter !== undefined) options?.onSlotChanged?.(artifactId, slotName);
      const { artifactId: _id, ...declaration } = slot;
      const { updatedAt, stale } = slotStatus(
        head ?? {
          slotName,
          version: null,
          createdAt: null,
          staleAfter: slot.staleAfter,
        },
        clock().getTime(),
      );
      return { ...version(artifactId), slot: { ...declaration, updatedAt, stale } };
    },
  );

  app.post<{ Params: { id: string; slot: string }; Body: LiveSlotPushRequest }>(
    `${base}/:id/slots/:slot/versions`,
    {
      bodyLimit: MAX_SLOT_BYTES + 1024,
      onRequest: authenticateBeforeBody,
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
      const result = await pushLiveSlot(
        {
          repositories: persistence().repositories,
          contentStore: dependencies.contentStore,
          contentReader: dependencies.contentReader,
          captureSlots,
          async writableEpoch(repositories) {
            return (await requireOpenForHuman(actor, artifactId, repositories)).epoch;
          },
          reportCleanupError(err) {
            request.log.error({ err }, 'Could not discard an uncommitted slot payload.');
          },
        },
        { artifactId, slotName, actorId: actor.actorId, idempotencyKey },
        rows,
        signal,
      );
      if (!result.replayed) options?.onSlotChanged?.(artifactId, slotName, result.version.version);
      const freshness = slotStatus(
        {
          slotName,
          version: result.version.version,
          createdAt: result.version.createdAt,
          staleAfter: result.staleAfter,
        },
        clock().getTime(),
      );
      return {
        ...version(artifactId),
        ...freshness,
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
      const { actor, signal } = await authorize(request, reply, LIVE_EDIT_OPERATION);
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
          requireOpen: actor.authenticationMethod === 'human-session',
          signal,
        })),
      };
    },
  );
  if (documentOnly || options !== undefined) {
    const getSettings = async (
      request: FastifyRequest<{ Params: { id: string } }>,
      reply: FastifyReply,
      action: typeof LIVE_EDIT_OPERATION | typeof READ_REVISION_OPERATION,
    ) => {
      const authorization = await authorize(request, reply, action);
      const current = await settings(request.params.id, persistence().repositories);
      return { ...authorization, current };
    };

    registerEngineRoutes(app, {
      async read(request, reply) {
        const { current, signal } = await getSettings(request, reply, READ_REVISION_OPERATION);
        if (options?.content === undefined) throw unavailable('Live content is unavailable.');
        void reply.header('Cache-Control', 'no-store');
        const adapter = options.content.get(current.liveType);
        const read = () => adapter.read(current, request.query.format ?? 'json', signal);
        return current.liveType === 'sheet' ? captureSlots(read) : read();
      },
      async edit(request, reply) {
        const { current, actor, signal } = await getSettings(request, reply, LIVE_EDIT_OPERATION);
        const authority = await dependencies.authenticator.authenticateLive?.(request);
        if (authority?.kind !== 'access-credential' || authority.actorId !== actor.actorId)
          throw new AuthorizationDeniedError();
        if (request.body.liveType !== undefined && request.body.liveType !== current.liveType)
          throw new ShelfCoreError(
            'INVALID_REQUEST',
            'The operation type does not match the artifact.',
            { retryable: false },
          );
        const body = { ...request.body, liveType: current.liveType };
        if (!Value.Check(LiveEditRequestSchema, body))
          throw new ShelfCoreError(
            'INVALID_REQUEST',
            'The live edit operations are invalid for this artifact type.',
            {
              retryable: false,
            },
          );
        if (options?.content === undefined || mint === undefined)
          throw unavailable('Live edits are unavailable.');
        return options.content.get(current.liveType).edit(
          {
            settings: current,
            actorId: actor.actorId,
            authority,
            signal,
            async actorName() {
              return (
                authority.displayName ??
                (await options.agentName?.(authority.installationId, authority.id)) ??
                'Agent'
              );
            },
            async mintTicket() {
              const ticket = await mint(
                {
                  artifactId: current.artifactId,
                  engine: current.liveType === 'board' ? 'tldraw' : 'yjs',
                  permission: 'edit',
                },
                authority,
                request,
                reply,
              );
              return ticket.ticket;
            },
          },
          body,
        );
      },
      async checkpoint(request, reply) {
        const { current } = await getSettings(request, reply, LIVE_EDIT_OPERATION);
        if (options?.checkpoint === undefined)
          throw unavailable('Live checkpoints are unavailable.');
        return { ...version(current.artifactId), revisionId: await options.checkpoint(current) };
      },
    });
  }
}

interface ArtifactRequest {
  Params: { id: string };
}
type ContentRequest = ArtifactRequest & { Querystring: LiveContentQuery };
type EditRequest = ArtifactRequest & { Body: LiveEditInput };

function registerEngineRoutes(
  app: FastifyInstance,
  handlers: {
    read(request: FastifyRequest<ContentRequest>, reply: FastifyReply): Promise<unknown>;
    edit(request: FastifyRequest<EditRequest>, reply: FastifyReply): Promise<unknown>;
    checkpoint(request: FastifyRequest<ArtifactRequest>, reply: FastifyReply): Promise<unknown>;
  },
): void {
  app.get<ContentRequest>(
    `${base}/:id/content`,
    {
      preSerialization: async (request, reply, body: unknown) => {
        const format = request.query.format ?? 'json';
        if (reply.statusCode !== 200 || format === 'tldr') return body;
        // Check the bytes a client decodes, before onSend can compress the response.
        const serialize = reply.getSerializationFunction('200') ?? JSON.stringify;
        const encoded = serialize(body as Record<string, unknown>);
        if (Buffer.byteLength(encoded) > LIVE_CONTENT_RESPONSE_BYTES[format]) {
          throw new ShelfCoreError(
            'LIVE_STATE_TOO_LARGE',
            'The live content response exceeds its size limit.',
            {
              retryable: false,
            },
          );
        }
        void reply.serializer(() => encoded);
        return body;
      },
      schema: {
        operationId: 'getLiveContentV1',
        params: LiveArtifactParamsSchema,
        querystring: LiveContentQuerySchema,
        response: { 200: LiveContentResultSchema, ...errors },
        security,
      },
    },
    handlers.read,
  );
  app.post<EditRequest>(
    `${base}/:id/edits`,
    {
      // Fastify's default AJV strips operation fields while trying earlier union branches.
      validatorCompiler:
        ({ schema }) =>
        (value) =>
          Value.Check(schema as TSchema, value)
            ? { value }
            : {
                error: [
                  {
                    instancePath: '',
                    schemaPath: '#',
                    keyword: 'schema',
                    params: {},
                    message: 'does not match the schema',
                  },
                ],
              },
      schema: {
        operationId: 'applyLiveEditsV1',
        params: LiveArtifactParamsSchema,
        body: LiveEditInputSchema,
        response: { 200: LiveEditResultSchema, ...errors },
        security,
      },
    },
    handlers.edit,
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
    handlers.checkpoint,
  );
}
