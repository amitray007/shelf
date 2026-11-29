import type { LiveInitialSeal } from '@shelf/core';
import {
  assertPostgresMigrationsCurrent,
  cleanupLiveHistory,
  createPostgresDatabase,
  createPostgresLiveRepositories,
  createPostgresLiveArtifacts,
  createPostgresLiveInitialSeal,
  type ShelfPostgresDatabase,
  migratePostgresToLatest,
  PostgresAuthRepository,
  PostgresCommentRepository,
  type PostgresDatabaseOptions,
  PostgresHtmlPreviewSettingsRepository,
  PostgresInstallationInventory,
  PostgresReferencedContentInventory,
  PostgresRevisionRepository,
  PostgresShareRepository,
} from '@shelf/postgres';
import {
  type ContentStorage,
  type ContentStorageConfig,
  createContentStorage,
} from '@shelf/storage';

import { emptyBoardSnapshot } from './live/engines/tldraw/snapshot.js';
import { emptySheetState } from './live/sheets/content.js';
import { createLiveSnapshotSource } from './live/snapshot.js';

export interface ShelfPersistenceConfig {
  postgres: PostgresDatabaseOptions;
  content: ContentStorageConfig;
}

export interface ShelfPersistence {
  liveArtifacts: ReturnType<typeof createPostgresLiveArtifacts>;
  contentStore: ContentStorage;
  contentReader: ContentStorage;
  contentInventory: ContentStorage;
  installationInventory: PostgresInstallationInventory;
  htmlPreviewSettingsRepository: PostgresHtmlPreviewSettingsRepository;
  revisionRepository: PostgresRevisionRepository;
  liveRepositories: ReturnType<typeof createPostgresLiveRepositories>;
  artifactDeletionRepository: PostgresRevisionRepository;
  shareRepository: PostgresShareRepository;
  commentRepository: PostgresCommentRepository;
  referencedContentInventory: PostgresReferencedContentInventory;
  authRepository: PostgresAuthRepository;
  cleanupLiveHistory(now: Date, limit: number): Promise<void>;
  migrate(): Promise<void>;
  assertMetadataCurrent(): Promise<void>;
  ready(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Assemble Shelf's production data plane without coupling core publishing or reads to a provider.
 * Migrations remain an explicit operator action and are never run implicitly by API replicas.
 */
export function createShelfPersistence(
  config: ShelfPersistenceConfig,
  initialSeal?: (transaction: ShelfPostgresDatabase) => LiveInitialSeal,
): ShelfPersistence {
  const contentStorage = createContentStorage(config.content);
  let database: ReturnType<typeof createPostgresDatabase>;
  try {
    database = createPostgresDatabase(config.postgres);
  } catch (error) {
    contentStorage.close();
    throw error;
  }
  const revisionRepository = new PostgresRevisionRepository(database);
  const liveRepositories = createPostgresLiveRepositories(database);
  return {
    liveArtifacts: createPostgresLiveArtifacts(
      database,
      initialSeal ??
        createPostgresLiveInitialSeal({
          source: createLiveSnapshotSource({
            repositories: liveRepositories,
            contentReader: contentStorage,
          }),
          contentStore: contentStorage,
          contentReader: contentStorage,
        }),
      (liveType) =>
        liveType === 'board'
          ? emptyBoardSnapshot()
          : liveType === 'sheet'
            ? emptySheetState()
            : new Uint8Array(),
    ),
    contentStore: contentStorage,
    contentReader: contentStorage,
    contentInventory: contentStorage,
    installationInventory: new PostgresInstallationInventory(database),
    htmlPreviewSettingsRepository: new PostgresHtmlPreviewSettingsRepository(database),
    revisionRepository,
    liveRepositories,
    artifactDeletionRepository: revisionRepository,
    shareRepository: new PostgresShareRepository(database),
    commentRepository: new PostgresCommentRepository(database),
    referencedContentInventory: new PostgresReferencedContentInventory(database),
    authRepository: new PostgresAuthRepository(database),
    cleanupLiveHistory: (now, limit) => cleanupLiveHistory(database, now, limit),
    async migrate(): Promise<void> {
      await migratePostgresToLatest(database);
    },
    async assertMetadataCurrent(): Promise<void> {
      await assertPostgresMigrationsCurrent(database);
    },
    async ready(): Promise<void> {
      await Promise.all([assertPostgresMigrationsCurrent(database), contentStorage.ready()]);
    },
    async close(): Promise<void> {
      contentStorage.close();
      await database.destroy();
    },
  };
}
