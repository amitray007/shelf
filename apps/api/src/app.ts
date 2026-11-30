import { randomBytes, randomUUID } from 'node:crypto';

import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import type { DashboardAccessService, HumanAuth } from '@shelf/auth';
import {
  ArtifactDefaultSharesSchema,
  ArtifactDeletionResultSchema,
  ArtifactPermanentDeletionResultSchema,
  ArtifactRecoveryResultSchema,
  CommentPostSchema,
  CommentSummarySchema,
  CommentThreadPageSchema,
  CommentThreadSchema,
  DashboardCredentialIssueSchema,
  DashboardCredentialPageSchema,
  DashboardCredentialRevokeSchema,
  DashboardCredentialSummarySchema,
  DashboardSessionSchema,
  ErrorEnvelopeSchema,
  FolderPublishResultSchema,
  FolderTreePageSchema,
  InlineContentSchema,
  ProtectedSessionAuthoritySchema,
  ProtectedSessionEstablishInputSchema,
  PublicShareResolutionSchema,
  PublishResultSchema,
  RevisionComparisonSchema,
  ShareCreateInputSchema,
  ShareCreateResultSchema,
  ShareManagementSummarySchema,
  SharePageSchema,
  TrashEmptyResultSchema,
  WorkspaceCreateResultSchema,
  WorkspaceDeleteResultSchema,
} from '@shelf/contracts';
import type {
  ArtifactCatalogRepository,
  ArtifactDeletionRepository,
  ArtifactIdentityRepository,
  ArtifactLifecycleRepository,
  ArtifactRetentionRepository,
  Authorizer,
  CommentRepository,
  ContentReader,
  ContentStore,
  FolderRevisionRepository,
  PublicShareCodeGenerator,
  RevisionComparisonRepository,
  RevisionRepository,
  ShareCapabilityCodec,
  ShareClock,
  ShareIdGenerator,
  ShareRepository,
} from '@shelf/core';
import { registerResponseCompression } from '@shelf/renderer';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { MemoryArtifactDeletionRepository } from './adapters/memory-artifact-deletion-repository.js';
import { MemoryCommentRepository } from './adapters/memory-comment-repository.js';
import { MemoryRevisionRepository } from './adapters/memory-revision-repository.js';
import { MemoryShareRepository } from './adapters/memory-share-repository.js';
import { TemporaryContentStore } from './adapters/temporary-content-store.js';
import { registerHumanAuthRoutes } from './auth/runtime.js';
import { type Authenticator, withRequestAuthentication } from './authenticate.js';
import { type ReadinessState, registerHealthRoutes } from './health.js';
import type { DashboardHtmlPreviewSettings } from './html-preview-settings.js';
import type { YjsEngine } from './live/engines/yjs/index.js';
import { type LiveArtifactHttpOptions, registerLiveArtifactRoutes } from './live/artifacts.js';
import { createLiveEngineRegistry } from './live/engines.js';
import type { BoardEngine } from './live/engines/tldraw/index.js';
import { liveRevocationsFor } from './live/revocations.js';
import { type LiveRoutesOptions, registerLiveRoutes } from './live/routes.js';
import { registerLiveAssets } from './live/engines/tldraw/assets.js';
import { liveSlotCaptureLimiter } from './live/slot-captures.js';
import { registerErrorHandler } from './plugins/errors.js';
import { registerArtifactRoutes } from './routes/artifacts.js';
import { registerCommentRoutes } from './routes/comments.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { FolderMultipartOpenApiSchema, registerFolderRoutes } from './routes/folders.js';
import { registerHtmlPreviewSettingsRoutes } from './routes/html-preview-settings.js';
import { registerPublicConfigRoute } from './routes/public-config.js';
import { PublishMultipartOpenApiSchema, registerPublishRoute } from './routes/publish.js';
import { registerRevisionRoutes } from './routes/revisions.js';
import { registerShareRoutes } from './routes/shares.js';
import { createHmacShareSecurityCodecs, type ViewerSessionTokenCodec } from './share-capability.js';
import { SHARE_READER_GUIDE } from './share-reader-guide.js';
import { registerWebApp } from './web-app.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    shelfMultipartBody?: 'file' | 'folder';
  }
}

export type { AuthenticationContext, Authenticator } from './authenticate.js';

export interface ShelfMultipartLimits {
  fieldNameSize: number;
  fieldSize: number;
  fields: number;
  fileSize: number;
  files: number;
  headerPairs: number;
  parts: number;
}

export const DEFAULT_MULTIPART_LIMITS: ShelfMultipartLimits = Object.freeze({
  fieldNameSize: 64,
  fieldSize: 16 * 1024,
  fields: 1,
  fileSize: 10 * 1024 * 1024,
  files: 1,
  headerPairs: 64,
  parts: 2,
});

function withoutNestedSchemaIds<T>(schema: T): T {
  const copy = structuredClone(schema);
  function visit(value: unknown, root: boolean): void {
    if (typeof value !== 'object' || value === null) return;
    if (!root && !Array.isArray(value)) delete (value as Record<string, unknown>).$id;
    for (const child of Object.values(value)) visit(child, false);
  }
  visit(copy, true);
  return copy;
}

export interface ShelfAppDependencies {
  authenticator: Authenticator;
  authorizer: Authorizer;
  contentStore: ContentStore;
  contentReader: ContentReader;
  revisionRepository: RevisionRepository &
    ArtifactIdentityRepository &
    ArtifactCatalogRepository &
    ArtifactLifecycleRepository &
    ArtifactRetentionRepository &
    FolderRevisionRepository &
    RevisionComparisonRepository;
  shareRepository: ShareRepository;
  commentRepository: CommentRepository;
  artifactDeletionRepository: ArtifactDeletionRepository;
  artifactClock?: () => Date;
  shareCapabilityCodec: ShareCapabilityCodec;
  viewerSessionTokenCodec: ViewerSessionTokenCodec;
  shareClock?: ShareClock;
  generateShareId?: ShareIdGenerator;
  generatePublicCode?: PublicShareCodeGenerator;
  privacyKey: string | Uint8Array;
}

export interface CreateShelfAppOptions {
  stagingRoot?: string;
  authenticator: Authenticator;
  authorizer: Authorizer;
  contentStore?: ContentStore;
  contentReader?: ContentReader;
  revisionRepository?: RevisionRepository &
    ArtifactIdentityRepository &
    ArtifactCatalogRepository &
    ArtifactLifecycleRepository &
    ArtifactRetentionRepository &
    FolderRevisionRepository &
    RevisionComparisonRepository;
  shareRepository?: ShareRepository;
  artifactDeletionRepository?: ArtifactDeletionRepository;
  artifactClock?: () => Date;
  shareCapabilityCodec?: ShareCapabilityCodec;
  viewerSessionTokenCodec?: ViewerSessionTokenCodec;
  shareClock?: ShareClock;
  generateShareId?: ShareIdGenerator;
  generatePublicCode?: PublicShareCodeGenerator;
  commentRepository?: CommentRepository;
  privacyKey?: string | Uint8Array;
  live?: LiveRoutesOptions & { yjs?: YjsEngine; board?: BoardEngine };
  liveArtifacts?: LiveArtifactHttpOptions;
  postgresMaxConnections?: number | undefined;
  documentLiveRoutes?: boolean;
  trustProxy?: number | string[];
  multipartLimits?: Partial<ShelfMultipartLimits>;
  logger?: FastifyServerOptions['logger'];
  humanAuth?: HumanAuth;
  health?: ReadinessState;
  rendererPublicOrigin?: string;
  tldrawLicenseKey?: string;
  allowedFrameOrigins?: readonly string[];
  webRoot?: string;
  dashboardAccess?: DashboardAccessService;
  htmlPreviewSettings?: DashboardHtmlPreviewSettings;
}

function isArtifactDeletionRepository(value: object): value is ArtifactDeletionRepository {
  const candidate = value as Partial<Record<keyof ArtifactDeletionRepository, unknown>>;
  return (
    typeof candidate.findArtifactForDeletion === 'function' &&
    typeof candidate.deleteArtifact === 'function' &&
    typeof candidate.recoverArtifact === 'function'
  );
}

export async function createShelfApp(options: CreateShelfAppOptions): Promise<FastifyInstance> {
  if (options.authenticator === undefined) {
    throw new Error('Shelf requires an explicit authenticator.');
  }
  if ((options.contentStore === undefined) !== (options.contentReader === undefined)) {
    throw new Error('Shelf requires contentStore and contentReader to be supplied together.');
  }
  let contentStore = options.contentStore;
  let contentReader = options.contentReader;
  if (contentStore === undefined || contentReader === undefined) {
    if (options.stagingRoot === undefined) {
      throw new Error('Shelf requires stagingRoot when content adapters are not supplied.');
    }
    const temporaryContentStore = new TemporaryContentStore(options.stagingRoot);
    contentStore = temporaryContentStore;
    contentReader = temporaryContentStore;
  }
  const trustProxy = options.trustProxy;
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy:
      typeof trustProxy === 'number' ? (_address, hop) => hop < trustProxy : (trustProxy ?? false),
    genReqId: () => randomUUID(),
  });
  let closing = false;
  app.addHook('preClose', (done) => {
    closing = true;
    done();
  });
  app.addHook('onResponse', (_request, _reply, done) => {
    // Node closes sockets idle at shutdown. Reap keep-alive sockets as active replies finish.
    if (closing) app.server.closeIdleConnections();
    done();
  });
  // Before any route: share JSON, documents, and text content all leave compressed.
  registerResponseCompression(app);
  const limits = { ...DEFAULT_MULTIPART_LIMITS, ...options.multipartLimits };
  const revisionRepository = options.revisionRepository ?? new MemoryRevisionRepository();
  const shareRepository = options.shareRepository ?? new MemoryShareRepository(revisionRepository);
  const commentRepository = options.commentRepository ?? new MemoryCommentRepository();
  let artifactDeletionRepository = options.artifactDeletionRepository;
  if (
    artifactDeletionRepository === undefined &&
    revisionRepository instanceof MemoryRevisionRepository &&
    shareRepository instanceof MemoryShareRepository
  ) {
    artifactDeletionRepository = new MemoryArtifactDeletionRepository(
      revisionRepository,
      shareRepository,
    );
  } else if (
    artifactDeletionRepository === undefined &&
    isArtifactDeletionRepository(revisionRepository)
  ) {
    artifactDeletionRepository = revisionRepository;
  }
  if (artifactDeletionRepository === undefined) {
    throw new Error(
      'Shelf requires artifactDeletionRepository when the revision repository does not implement artifact deletion.',
    );
  }
  const defaultSecurityCodecs = createHmacShareSecurityCodecs(randomBytes(32));
  const dependencies: ShelfAppDependencies = {
    authenticator: options.authenticator,
    authorizer: options.authorizer,
    contentStore,
    contentReader,
    revisionRepository,
    shareRepository,
    commentRepository,
    privacyKey: options.privacyKey ?? randomBytes(32),
    artifactDeletionRepository,
    ...(options.artifactClock === undefined ? {} : { artifactClock: options.artifactClock }),
    shareCapabilityCodec: options.shareCapabilityCodec ?? defaultSecurityCodecs.capability,
    viewerSessionTokenCodec: options.viewerSessionTokenCodec ?? defaultSecurityCodecs.viewerSession,
    ...(options.shareClock === undefined ? {} : { shareClock: options.shareClock }),
    ...(options.generateShareId === undefined ? {} : { generateShareId: options.generateShareId }),
    ...(options.generatePublicCode === undefined
      ? {}
      : { generatePublicCode: options.generatePublicCode }),
  };

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Shelf API', version: '1.0.0' },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
          cookieAuth: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
        },
      },
    },
    transform({ schema, url, route }) {
      if (route.config?.shelfMultipartBody === 'file') {
        return { schema: { ...schema, body: PublishMultipartOpenApiSchema }, url };
      }
      if (route.config?.shelfMultipartBody === 'folder') {
        return { schema: { ...schema, body: FolderMultipartOpenApiSchema }, url };
      }
      return { schema, url };
    },
  });
  await app.register(multipart, { throwFileSizeLimit: true, limits });
  registerErrorHandler(app);
  app.addHook('onRequest', (_request, _reply, done) => withRequestAuthentication(done));
  const live =
    options.live ??
    (options.documentLiveRoutes === true
      ? {
          origin: 'https://shelf.example',
          engines: createLiveEngineRegistry(),
          artifacts: {
            async findActiveLiveArtifact() {
              return undefined;
            },
            async mayEdit() {
              return false;
            },
          },
        }
      : undefined);
  let mintLiveTicket: Awaited<ReturnType<typeof registerLiveRoutes>>['mint'] | undefined;
  liveSlotCaptureLimiter(app, options.postgresMaxConnections);
  if (live !== undefined) {
    options.live?.yjs?.register(live.engines);
    const { mint, mintBoardAgentTicket } = await registerLiveRoutes(app, dependencies, live);
    mintLiveTicket = mint;
    if (options.live?.board !== undefined)
      options.live.board.register(app, dependencies, live, mintBoardAgentTicket);
    else if (options.liveArtifacts !== undefined)
      registerLiveAssets(
        app,
        dependencies,
        live,
        options.liveArtifacts.persistence.repositories,
        false,
      );
  }
  if (options.liveArtifacts !== undefined || options.documentLiveRoutes === true) {
    registerLiveArtifactRoutes(
      app,
      dependencies,
      options.liveArtifacts,
      options.documentLiveRoutes,
      mintLiveTicket,
      live?.origin,
    );
  }
  if (options.health !== undefined) registerHealthRoutes(app, options.health);
  if (options.humanAuth !== undefined) {
    await registerHumanAuthRoutes(
      app,
      options.humanAuth,
      options.live === undefined ? undefined : liveRevocationsFor(app),
    );
  }
  app.addSchema(PublishResultSchema);
  app.addSchema(FolderPublishResultSchema);
  app.addSchema(FolderTreePageSchema);
  app.addSchema(ErrorEnvelopeSchema);
  app.addSchema(ArtifactDeletionResultSchema);
  app.addSchema(ArtifactPermanentDeletionResultSchema);
  app.addSchema(TrashEmptyResultSchema);
  app.addSchema(withoutNestedSchemaIds(ArtifactRecoveryResultSchema));
  app.addSchema(RevisionComparisonSchema);
  app.addSchema(withoutNestedSchemaIds(ShareManagementSummarySchema));
  app.addSchema(withoutNestedSchemaIds(ArtifactDefaultSharesSchema));
  app.addSchema(withoutNestedSchemaIds(ShareCreateResultSchema));
  app.addSchema(withoutNestedSchemaIds(ShareCreateInputSchema));
  app.addSchema(withoutNestedSchemaIds(SharePageSchema));
  app.addSchema(withoutNestedSchemaIds(PublicShareResolutionSchema));
  app.addSchema(withoutNestedSchemaIds(ProtectedSessionEstablishInputSchema));
  app.addSchema(withoutNestedSchemaIds(ProtectedSessionAuthoritySchema));
  app.addSchema(withoutNestedSchemaIds(DashboardSessionSchema));
  app.addSchema(withoutNestedSchemaIds(DashboardCredentialPageSchema));
  app.addSchema(withoutNestedSchemaIds(DashboardCredentialIssueSchema));
  app.addSchema(withoutNestedSchemaIds(DashboardCredentialRevokeSchema));
  app.addSchema(DashboardCredentialSummarySchema);
  app.addSchema(WorkspaceCreateResultSchema);
  app.addSchema(WorkspaceDeleteResultSchema);
  app.addSchema(CommentPostSchema);
  app.addSchema(CommentThreadSchema);
  app.addSchema(CommentThreadPageSchema);
  app.addSchema(CommentSummarySchema);
  app.addSchema(InlineContentSchema);
  await registerPublishRoute(app, dependencies, limits);
  await registerFolderRoutes(app, dependencies);
  await registerArtifactRoutes(
    app,
    dependencies,
    options.liveArtifacts?.persistence.repositories,
    options.liveArtifacts?.restore,
    options.liveArtifacts?.lifecycle,
  );
  await registerRevisionRoutes(app, dependencies);
  const shareReader = await registerShareRoutes(
    app,
    dependencies,
    options.liveArtifacts?.lifecycle,
    options.liveArtifacts?.persistence.repositories,
  );
  await registerCommentRoutes(app, dependencies);
  if (options.dashboardAccess !== undefined) {
    registerDashboardRoutes(app, {
      authenticator: dependencies.authenticator,
      access: options.dashboardAccess,
      ...(options.htmlPreviewSettings === undefined
        ? {}
        : { settings: options.htmlPreviewSettings }),
    });
  }
  if (options.htmlPreviewSettings !== undefined) {
    registerHtmlPreviewSettingsRoutes(app, {
      authenticator: dependencies.authenticator,
      settings: options.htmlPreviewSettings,
    });
  }
  registerPublicConfigRoute(
    app,
    options.rendererPublicOrigin,
    options.tldrawLicenseKey,
    options.liveArtifacts?.sheetsEnabled,
  );
  app.get('/llms.txt', { schema: { hide: true } }, async (_request, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Robots-Tag', 'noindex, nofollow, noarchive')
      .header('Referrer-Policy', 'no-referrer')
      .type('text/plain; charset=utf-8')
      .send(SHARE_READER_GUIDE),
  );
  app.get('/api/v1/openapi.json', { schema: { hide: true } }, async (_request, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Robots-Tag', 'noindex, nofollow, noarchive')
      .send(app.swagger()),
  );
  if (options.webRoot !== undefined) {
    await registerWebApp(app, {
      root: options.webRoot,
      ...(live === undefined ? {} : { origin: live.origin }),
      shareReader,
      sheetEditorWasm: options.liveArtifacts?.sheetsEnabled === true,
      ...(options.rendererPublicOrigin === undefined
        ? {}
        : { rendererOrigin: options.rendererPublicOrigin }),
      ...(options.allowedFrameOrigins === undefined
        ? {}
        : { allowedFrameOrigins: options.allowedFrameOrigins }),
    });
  }
  await app.ready();
  return app;
}
