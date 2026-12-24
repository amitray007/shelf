import { type Migration, type MigrationProvider, Migrator } from 'kysely/migration';

import type { ShelfPostgresDatabase } from './database.js';
import { initialMigration } from './migrations/0001_initial.js';
import { humanAuthMigration } from './migrations/0002_human_auth.js';
import { accessCredentialsMigration } from './migrations/0003_access_credentials.js';
import { artifactLifecycleMigration } from './migrations/0004_artifact_lifecycle.js';
import { folderSnapshotsMigration } from './migrations/0005_folder_snapshots.js';
import { sharesMigration } from './migrations/0006_shares.js';
import { artifactDeletionMigration } from './migrations/0007_artifact_deletion.js';
import { workspacesMigration } from './migrations/0008_workspaces.js';
import { shareAccessPoliciesMigration } from './migrations/0009_share_access_policies.js';
import { permanentPublicSharesMigration } from './migrations/0010_permanent_public_shares.js';
import { artifactDefaultSharesMigration } from './migrations/0011_artifact_default_shares.js';
import { commentsMigration } from './migrations/0012_comments.js';
import { actorDisplayNamesMigration } from './migrations/0013_actor_display_names.js';
import { workspaceDeletionMigration } from './migrations/0014_workspace_deletion.js';
import { artifactRetentionMigration } from './migrations/0015_artifact_retention.js';
import { shareRevisionAccessMigration } from './migrations/0016_share_revision_access.js';

import { htmlPreviewSettingsMigration } from './migrations/0017_html_preview_settings.js';
import { shareCommentLimitMigration } from './migrations/0018_share_comment_limit.js';

import { liveSnapshotsMigration } from './migrations/0020_live_snapshots.js';
import { liveArtifactsMigration } from './migrations/0019_live_artifacts.js';

import { liveCleanupMigration } from './migrations/0022_live_cleanup.js';
import { liveEditPlansMigration } from './migrations/0023_live_edit_plans.js';
import { liveRestoresMigration } from './migrations/0021_live_restores.js';
import { liveRetentionMigration } from './migrations/0024_live_retention.js';
import { liveFrozenGroupsMigration } from './migrations/0025_live_frozen_groups.js';
import { liveFrozenSlotsMigration } from './migrations/0026_live_frozen_slots.js';
import { liveSlotFreshnessMigration } from './migrations/0027_live_slot_freshness.js';
import { credentialGrantsMigration } from './migrations/0028_credential_grants.js';
import { humanLiveGrantsMigration } from './migrations/0029_human_live_grants.js';
import { contentPurgeIndexesMigration } from './migrations/0030_content_purge_indexes.js';
import { commentIdempotencyMigration } from './migrations/0031_comment_idempotency.js';

const migrations = Object.freeze<Record<string, Migration>>({
  '0001_initial': initialMigration,
  '0002_human_auth': humanAuthMigration,
  '0003_access_credentials': accessCredentialsMigration,
  '0004_artifact_lifecycle': artifactLifecycleMigration,
  '0005_folder_snapshots': folderSnapshotsMigration,
  '0006_shares': sharesMigration,
  '0007_artifact_deletion': artifactDeletionMigration,
  '0008_workspaces': workspacesMigration,
  '0009_share_access_policies': shareAccessPoliciesMigration,
  '0010_permanent_public_shares': permanentPublicSharesMigration,
  '0011_artifact_default_shares': artifactDefaultSharesMigration,
  '0012_comments': commentsMigration,
  '0013_actor_display_names': actorDisplayNamesMigration,
  '0014_workspace_deletion': workspaceDeletionMigration,
  '0015_artifact_retention': artifactRetentionMigration,
  '0016_share_revision_access': shareRevisionAccessMigration,
  '0017_html_preview_settings': htmlPreviewSettingsMigration,
  '0018_share_comment_limit': shareCommentLimitMigration,
  '0019_live_artifacts': liveArtifactsMigration,
  '0020_live_snapshots': liveSnapshotsMigration,
  '0021_live_restores': liveRestoresMigration,
  '0022_live_cleanup': liveCleanupMigration,
  '0023_live_edit_plans': liveEditPlansMigration,
  '0024_live_retention': liveRetentionMigration,
  '0025_live_frozen_groups': liveFrozenGroupsMigration,
  '0026_live_frozen_slots': liveFrozenSlotsMigration,
  '0027_live_slot_freshness': liveSlotFreshnessMigration,
  '0028_credential_grants': credentialGrantsMigration,
  '0029_human_live_grants': humanLiveGrantsMigration,
  '0030_content_purge_indexes': contentPurgeIndexesMigration,
  '0031_comment_idempotency': commentIdempotencyMigration,
});

const provider: MigrationProvider = {
  async getMigrations() {
    return migrations;
  },
};

export function createPostgresMigrator(database: ShelfPostgresDatabase): Migrator {
  return new Migrator({ db: database, provider });
}

export interface MigrationResult {
  migrationName: string;
  status: 'Success' | 'Error' | 'NotExecuted';
}

export async function migratePostgresToLatest(
  database: ShelfPostgresDatabase,
): Promise<MigrationResult[]> {
  const migrator = createPostgresMigrator(database);
  const result = await migrator.migrateToLatest();
  if (result.error !== undefined) {
    throw new Error('PostgreSQL migration failed.', { cause: result.error });
  }
  return (result.results ?? []).map(({ migrationName, status }) => ({ migrationName, status }));
}

export async function assertPostgresMigrationsCurrent(
  database: ShelfPostgresDatabase,
): Promise<void> {
  const applied = await createPostgresMigrator(database).getMigrations();
  if (
    applied.length !== Object.keys(migrations).length ||
    applied.some((item) => item.executedAt === undefined)
  ) {
    throw new Error('PostgreSQL migrations are not current. Run shelf-admin migrate.');
  }
}
