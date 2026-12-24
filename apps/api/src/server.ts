import { randomBytes } from 'node:crypto';
import {
  createAccessCredentialService,
  createDashboardAccessService,
  createHumanAuth,
  type HumanAuth,
} from '@shelf/auth';
import {
  createHtmlPreviewSettingsService,
  createLiveGroupingService,
  createLiveRestoreService,
  createLiveSealer,
  type LiveArtifactLifecycleHooks,
  type LiveGroupingOptions,
  type LiveInitialSeal,
} from '@shelf/core';
import { acquireLiveAdmissionLease, type ShelfPostgresDatabase } from '@shelf/postgres';
import type { FastifyInstance } from 'fastify';
import { createShelfApp } from './app.js';
import { createHybridAuthenticator, createShelfAuthorizer } from './auth/runtime.js';
import { createReadinessState, type ReadinessState } from './health.js';
import { createDashboardHtmlPreviewSettings } from './html-preview-settings.js';
import { createLiveArtifactAccessReader } from './live/access.js';
import { createLiveEngineRegistry } from './live/engines.js';
import { createBoardEngine } from './live/engines/tldraw/index.js';
import { createBoardContentAdapter } from './live/content/board.js';
import { createRichTextImageCapture } from './live/content/images.js';
import { createLiveContentRegistry } from './live/content/registry.js';
import { createDataAdapter } from './live/data/adapter.js';
import { createDocAdapter } from './live/edits/doc-adapter.js';
import { createSheetAdapter } from './live/sheets/adapter.js';
import { readSheetBindings } from './live/sheets/content.js';
import { createSlidesAdapter } from './live/slides/adapter.js';
import { createYjsEngine } from './live/engines/yjs/index.js';
import { createLiveSnapshotSource } from './live/snapshot.js';
import { liveRevocationsFor } from './live/revocations.js';
import type { LiveRoutesOptions } from './live/routes.js';
import { createShelfPersistence, type ShelfPersistence } from './persistence.js';
import { DEFAULT_BOARD_ASSET_MAX_BYTES, type ShelfServerConfig } from './server-config.js';
import { createHmacShareSecurityCodecs } from './share-capability.js';

export interface ShelfServer {
  readonly app: FastifyInstance;
  readonly readiness: ReadinessState;
  start(): Promise<string>;
  close(): Promise<void>;
}

export const COMMENT_ABUSE_CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;
export const COMMENT_ABUSE_CLEANUP_BATCH_SIZE = 500;
const COMMENT_ABUSE_CLEANUP_MAX_BATCHES = 10;
export const ARTIFACT_RETENTION_CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;
export const ARTIFACT_RETENTION_CLEANUP_BATCH_SIZE = 100;
const ARTIFACT_RETENTION_CLEANUP_MAX_BATCHES = 10;
const CONTENT_PURGE_MAX_BATCHES = 200;

export interface CommentAbuseCleanupSchedulerOptions {
  intervalMs?: number;
  batchSize?: number;
  now?: () => Date;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

interface CommentAbuseCleanupScheduler {
  start(): void;
  stop(): Promise<void>;
}

export interface ArtifactRetentionCleanupSchedulerOptions extends CommentAbuseCleanupSchedulerOptions {
  onTrash?: () => void;
  liveSeal?: LiveArtifactLifecycleHooks['beforeTrash'];
  cleanupLiveHistory?: ShelfPersistence['cleanupLiveHistory'];
}

export function createArtifactRetentionCleanupScheduler(
  persistence: Pick<ShelfPersistence, 'revisionRepository' | 'contentStore'>,
  logger: FastifyInstance['log'],
  options: ArtifactRetentionCleanupSchedulerOptions = {},
): CommentAbuseCleanupScheduler {
  const intervalMs = options.intervalMs ?? ARTIFACT_RETENTION_CLEANUP_INTERVAL_MS;
  const batchSize = options.batchSize ?? ARTIFACT_RETENTION_CLEANUP_BATCH_SIZE;
  const now = options.now ?? (() => new Date());
  const schedule = options.setInterval ?? setInterval;
  const cancel = options.clearInterval ?? clearInterval;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let stopping = false;

  async function purgeContentBatch(limit: number): Promise<{ queued: number; purged: number }> {
    const queued = await persistence.revisionRepository.listQueuedContentPurges(limit);
    let purged = 0;
    for (const item of queued) {
      if (stopping) break;
      try {
        await persistence.contentStore.deleteSealed(item.content_id);
        await persistence.revisionRepository.completeContentPurge(item.content_id);
        purged += 1;
      } catch (error) {
        await persistence.revisionRepository.failContentPurge(item.content_id, now());
        logger.error(
          { err: error, contentId: item.content_id, artifactId: item.artifact_id },
          'Shelf retained a failed content purge for retry.',
        );
      }
    }
    return { queued: queued.length, purged };
  }

  async function purgeQueuedContent(): Promise<void> {
    const limit = batchSize * 5;
    for (let batch = 0; batch < CONTENT_PURGE_MAX_BATCHES; batch += 1) {
      if (stopping) return;
      const { queued, purged } = await purgeContentBatch(limit);
      // A batch that frees nothing points to a storage outage, so the rest waits for the next pass.
      if (queued < limit || purged === 0) return;
    }
  }

  async function drain(): Promise<void> {
    if (running !== undefined) return running;
    running = (async () => {
      try {
        for (let batch = 0; batch < ARTIFACT_RETENTION_CLEANUP_MAX_BATCHES; batch += 1) {
          const count = await persistence.revisionRepository.trashDueArtifacts(
            now(),
            batchSize,
            options.liveSeal,
          );
          if (count > 0) options.onTrash?.();
          if (count < batchSize) break;
        }
        for (let batch = 0; batch < ARTIFACT_RETENTION_CLEANUP_MAX_BATCHES; batch += 1) {
          const count = await persistence.revisionRepository.purgeExpiredArtifacts(
            now(),
            batchSize,
          );
          if (count < batchSize) break;
        }
        await options.cleanupLiveHistory?.(now(), batchSize);
        await purgeQueuedContent();
      } catch (error) {
        logger.error({ err: error }, 'Shelf artifact retention cleanup failed.');
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  return {
    start() {
      if (timer !== undefined) return;
      stopping = false;
      void drain();
      timer = schedule(() => void drain(), intervalMs);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref();
      }
    },
    async stop() {
      stopping = true;
      if (timer !== undefined) {
        cancel(timer);
        timer = undefined;
      }
      await running;
    },
  };
}

export function createCommentAbuseCleanupScheduler(
  repository: ShelfPersistence['commentRepository'],
  logger: FastifyInstance['log'],
  options: CommentAbuseCleanupSchedulerOptions = {},
): CommentAbuseCleanupScheduler {
  const intervalMs = options.intervalMs ?? COMMENT_ABUSE_CLEANUP_INTERVAL_MS;
  const batchSize = options.batchSize ?? COMMENT_ABUSE_CLEANUP_BATCH_SIZE;
  const now = options.now ?? (() => new Date());
  const schedule = options.setInterval ?? setInterval;
  const cancel = options.clearInterval ?? clearInterval;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;

  async function drain(): Promise<void> {
    if (running !== undefined) return running;
    running = (async () => {
      try {
        for (let batch = 0; batch < COMMENT_ABUSE_CLEANUP_MAX_BATCHES; batch += 1) {
          const removed = await repository.cleanupExpiredAbuse(now().toISOString(), batchSize);
          if (removed < batchSize) break;
        }
      } catch (error) {
        logger.error({ err: error }, 'Shelf comment abuse metadata cleanup failed.');
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  return {
    start() {
      if (timer !== undefined) return;
      void drain();
      timer = schedule(() => void drain(), intervalMs);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref();
      }
    },
    async stop() {
      if (timer !== undefined) {
        cancel(timer);
        timer = undefined;
      }
      await running;
    },
  };
}

export type ShelfServerLiveOptions = Partial<Omit<LiveRoutesOptions, 'origin'>> & {
  grouping?: Partial<LiveGroupingOptions>;
  initialSeal?: (transaction: ShelfPostgresDatabase) => LiveInitialSeal;
};

export async function createShelfServer(
  config: ShelfServerConfig,
  live?: ShelfServerLiveOptions,
): Promise<ShelfServer> {
  const persistence = createShelfPersistence(config.persistence, live?.initialSeal);
  const shareSecurity = createHmacShareSecurityCodecs(config.share.signingKey);
  let humanAuth: HumanAuth | undefined;
  let app: FastifyInstance | undefined;
  try {
    const shelfHumanAuth = createHumanAuth({
      connectionString: config.persistence.postgres.connectionString,
      baseUrl: config.auth.baseUrl,
      secret: config.auth.secret,
      // Naming a frame origin is what says this deployment is embedded, and an
      // embedded Shelf needs a cookie that survives a third-party context.
      // Deriving it here keeps the two from drifting apart: a deployment cannot
      // be framed but still hand out a cookie the browser will refuse to send.
      framed: (config.allowedFrameOrigins ?? []).length > 0,
    });
    humanAuth = shelfHumanAuth;
    const credentials = createAccessCredentialService({ repository: persistence.authRepository });
    const readiness = createReadinessState(() => persistence.ready());
    const authorizer = createShelfAuthorizer(credentials);
    const admissions = { accepting: true };
    const engines = live?.engines ?? createLiveEngineRegistry();
    const repositories = persistence.liveRepositories;
    const now = () => new Date();
    const sealer = createLiveSealer({
      ...persistence,
      source: createLiveSnapshotSource(),
    });
    const reportError = (error: unknown) =>
      app?.log.error({ err: error }, 'Shelf live commit follow-up failed.');
    const grouping = createLiveGroupingService({
      repositories,
      sealer,
      now,
      schedule(delay, run) {
        const timer = setTimeout(() => void run(), delay).unref();
        return () => clearTimeout(timer);
      },
      onError: reportError,
      options: { ...config.liveGrouping, ...live?.grouping },
    });
    const beforeTrash = { seal: grouping.sealBeforeTrash, onError: reportError };
    const origin = new URL(config.auth.baseUrl).origin;
    const captureImages = createRichTextImageCapture({
      dependencies: { ...persistence, authorizer },
      repositories,
      origin,
      maxTotalBytes: config.boardAssetMaxBytes ?? DEFAULT_BOARD_ASSET_MAX_BYTES,
      reportError,
    });
    const yjs = createYjsEngine({
      repositories,
      updates: grouping,
      pacing: config.liveAgentPacing ?? 'auto',
      recordUpdate: grouping.recordUpdate,
      captureImages,
      async lastEditorDisconnected(key) {
        return admissions.accepting ? grouping.lastEditorDisconnected(key) : null;
      },
      reportError,
    });
    if (live?.engines === undefined) yjs.register(engines);
    const board = createBoardEngine(
      {
        repositories,
        grouping,
        now,
        onError: reportError,
        pacing: config.liveAgentPacing ?? 'auto',
      },
      config.tldrawLicenseKey ?? '',
    );
    const yjsContent = {
      repositories,
      runAgentSession: yjs.runAgentSession,
      origin,
      loopbackUrl() {
        const address = app?.server.address();
        if (address === undefined || address === null || typeof address === 'string')
          throw new Error('The live gateway is unavailable.');
        const host = address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
        return `ws://${host}:${address.port}/api/v1/live/connect`;
      },
    };
    const content = createLiveContentRegistry();
    content.register('doc', createDocAdapter(yjsContent));
    content.register('data', createDataAdapter(yjsContent));
    content.register(
      'sheet',
      createSheetAdapter({ ...yjsContent, contentReader: persistence.contentReader }),
    );
    content.register('slides', createSlidesAdapter(yjsContent));
    if (board !== undefined)
      content.register(
        'board',
        createBoardContentAdapter(repositories, board.applyBoardOperations, {
          contentReader: persistence.contentReader,
          maxAssetBytes: config.boardAssetMaxBytes ?? DEFAULT_BOARD_ASSET_MAX_BYTES,
        }),
      );
    const restore = createLiveRestoreService({
      repositories,
      sealer,
      contentReader: persistence.contentReader,
      now,
      onEpochChanged(key) {
        yjs.epochChanged(key);
        board?.invalidateEpoch(key.artifactId, key.epoch);
      },
    });
    const shelfApp = await createShelfApp({
      postgresMaxConnections: config.persistence.postgres.maxConnections,
      ...(config.trustProxy === undefined ? {} : { trustProxy: config.trustProxy }),
      ...(board === undefined || config.tldrawLicenseKey === undefined
        ? {}
        : { tldrawLicenseKey: config.tldrawLicenseKey }),
      live: {
        ...live,
        ...(config.boardAssetMaxBytes === undefined
          ? {}
          : { boardAssetMaxBytes: config.boardAssetMaxBytes }),
        admissions,
        async drain() {
          await Promise.all([yjs.drain(), board?.close(), grouping.drain()]);
        },
        origin,
        engines,
        assertWritable: grouping.assertWritable,
        sheetBindings: (artifactId, epoch, signal) =>
          readSheetBindings(
            { repositories, contentReader: persistence.contentReader },
            artifactId,
            epoch,
            signal,
          ),
        ...(board === undefined ? {} : { board }),
        artifacts:
          live?.artifacts ??
          createLiveArtifactAccessReader(
            persistence.revisionRepository,
            persistence.liveArtifacts.repositories,
            authorizer,
          ),
      },
      liveArtifacts: {
        persistence: persistence.liveArtifacts,
        captureImages,
        content,
        async agentName(installationId, credentialId) {
          const credential = await persistence.authRepository.findInstallationCredential(
            installationId,
            credentialId,
          );
          return credential?.actorName;
        },
        restore,
        onEditModeChanged: yjs.lockChanged,
        onSlotChanged: yjs.slotChanged,
        checkpoint: grouping.checkpoint,
        lifecycle: {
          beforeTrash,
          afterRecovery: grouping.sealAfterRecovery,
          onRecoveryError(error, artifactId) {
            app?.log.error({ err: error, artifactId }, 'Shelf post-recovery sealing failed.');
          },
        },
        boardEnabled: board !== undefined,
        sheetsEnabled: config.sheetsEnabled ?? false,
      },
      authenticator: createHybridAuthenticator({
        humanAuth: shelfHumanAuth,
        credentials,
        actors: persistence.authRepository,
      }),
      authorizer,
      dashboardAccess: createDashboardAccessService({
        repository: persistence.authRepository,
        credentials,
      }),
      htmlPreviewSettings: createDashboardHtmlPreviewSettings({
        installationId: config.installationId,
        appOrigin: config.auth.baseUrl,
        owners: persistence.authRepository,
        settings: createHtmlPreviewSettingsService({
          installationId: config.installationId,
          repository: persistence.htmlPreviewSettingsRepository,
          appOrigin: config.auth.baseUrl,
          ...(config.rendererPublicOrigin === undefined
            ? {}
            : { rendererOrigin: config.rendererPublicOrigin }),
          ...(config.trustedResourceOrigins === undefined
            ? {}
            : { defaultTrustedResourceOrigins: config.trustedResourceOrigins }),
        }),
      }),
      humanAuth: shelfHumanAuth,
      contentStore: persistence.contentStore,
      contentReader: persistence.contentReader,
      multipartLimits: { fileSize: config.maxFileBytes },
      revisionRepository: persistence.revisionRepository,
      artifactDeletionRepository: persistence.artifactDeletionRepository,
      shareRepository: persistence.shareRepository,
      commentRepository: persistence.commentRepository,
      privacyKey: config.privacy?.key ?? randomBytes(32),
      shareCapabilityCodec: shareSecurity.capability,
      viewerSessionTokenCodec: shareSecurity.viewerSession,
      health: readiness,
      logger: true,
      ...(config.rendererPublicOrigin === undefined
        ? {}
        : { rendererPublicOrigin: config.rendererPublicOrigin }),
      ...(config.allowedFrameOrigins === undefined
        ? {}
        : { allowedFrameOrigins: config.allowedFrameOrigins }),
      ...(config.webRoot === undefined ? {} : { webRoot: config.webRoot }),
    });
    app = shelfApp;
    const abuseCleanup = createCommentAbuseCleanupScheduler(
      persistence.commentRepository,
      shelfApp.log,
      config.commentAbuseCleanup,
    );
    const retentionCleanup = createArtifactRetentionCleanupScheduler(persistence, shelfApp.log, {
      ...config.artifactRetentionCleanup,
      cleanupLiveHistory: persistence.cleanupLiveHistory,
      liveSeal: beforeTrash,
      onTrash: () => liveRevocationsFor(shelfApp).publish({ kind: 'artifacts-changed' }),
    });

    let closePromise: Promise<void> | undefined;
    let releaseLease: (() => Promise<void>) | undefined;
    const close = () => {
      admissions.accepting = false;
      closePromise ??= (async () => {
        readiness.markStopping();
        grouping.close();
        try {
          await closeServer(readiness, shelfApp, shelfHumanAuth, persistence, [
            abuseCleanup,
            retentionCleanup,
          ]);
        } finally {
          await releaseLease?.();
        }
      })();
      return closePromise;
    };
    const onLeaseLost = (error: Error) => {
      shelfApp.log.error({ err: error }, 'Shelf lost the live admission lease.');
      // oxlint-disable-next-line promise/no-promise-in-callback -- pg emits connection errors synchronously.
      void close().catch(reportError);
    };
    return {
      app: shelfApp,
      readiness,
      async start() {
        releaseLease = await acquireLiveAdmissionLease(
          config.persistence.postgres,
          'online',
          onLeaseLost,
        );
        try {
          await persistence.ready();
          await grouping.sweepOrphans(config.installationId);
          const address = await shelfApp.listen({ host: config.host, port: config.port });
          readiness.markStarted();
          abuseCleanup.start();
          retentionCleanup.start();
          return address;
        } catch (error) {
          await close().catch(reportError);
          throw error;
        }
      },
      close,
    };
  } catch (error) {
    await app?.close().catch(() => undefined);
    await humanAuth?.close().catch(() => undefined);
    await persistence.close().catch(() => undefined);
    throw error;
  }
}

async function closeServer(
  readiness: ReadinessState,
  app: FastifyInstance,
  humanAuth: HumanAuth,
  persistence: ShelfPersistence,
  cleanupSchedulers: CommentAbuseCleanupScheduler[] = [],
): Promise<void> {
  readiness.markStopping();
  const failures: unknown[] = [];
  const cleanupResults = await Promise.allSettled(
    cleanupSchedulers.map((scheduler) => scheduler.stop()),
  );
  for (const result of cleanupResults)
    if (result.status === 'rejected') failures.push(result.reason);
  await app.close().catch((error: unknown) => failures.push(error));
  const dependencyResults = await Promise.allSettled([humanAuth.close(), persistence.close()]);
  for (const result of dependencyResults)
    if (result.status === 'rejected') failures.push(result.reason);
  if (failures.length > 0) throw new AggregateError(failures, 'Shelf shutdown failed.');
}
