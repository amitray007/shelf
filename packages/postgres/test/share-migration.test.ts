import { randomBytes } from 'node:crypto';

import type { StoredPublish } from '@shelf/core';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import {
  createPostgresDatabase,
  migratePostgresToLatest,
  PostgresRevisionRepository,
} from '../src/index.js';
import { initialMigration } from '../src/migrations/0001_initial.js';
import { humanAuthMigration } from '../src/migrations/0002_human_auth.js';
import { accessCredentialsMigration } from '../src/migrations/0003_access_credentials.js';
import { artifactLifecycleMigration } from '../src/migrations/0004_artifact_lifecycle.js';
import { folderSnapshotsMigration } from '../src/migrations/0005_folder_snapshots.js';
import { sharesMigration } from '../src/migrations/0006_shares.js';
import { shareAccessPoliciesMigration } from '../src/migrations/0009_share_access_policies.js';
import { permanentPublicSharesMigration } from '../src/migrations/0010_permanent_public_shares.js';
import { commentsMigration } from '../src/migrations/0012_comments.js';

const adminConnectionString = process.env.SHELF_TEST_POSTGRES_URL;
const describePostgres = adminConnectionString === undefined ? describe.skip : describe;

function publish(artifactId: string, revisionId: string, character: string): StoredPublish {
  return {
    apiVersion: 'v1',
    installationId: 'installation-main',
    workspaceId: 'workspace-main',
    artifactId,
    revisionId,
    content: {
      contentId: `cnt_${character.repeat(32)}`,
      contentHash: `sha256:${character.repeat(64)}`,
      byteCount: 7,
    },
    originalFileName: `${character}.md`,
    mediaType: 'text/markdown',
    provenance: {
      classification: 'direct-publish',
      observed: { actorId: 'actor-publisher', operation: 'file.publish' },
    },
    publisherMetadata: {},
  };
}

describePostgres('shares migration', () => {
  it('adds scoped share constraints and refuses a lossy rollback', async () => {
    const databaseName = `shelf_share_migration_${randomBytes(8).toString('hex')}`;
    const targetUrl = new URL(adminConnectionString as string);
    targetUrl.pathname = `/${databaseName}`;
    const admin = new Pool({ connectionString: adminConnectionString });
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const database = createPostgresDatabase({ connectionString: targetUrl.toString() });
    try {
      const preShares = new Migrator({
        db: database,
        provider: {
          async getMigrations() {
            return {
              '0001_initial': initialMigration,
              '0002_human_auth': humanAuthMigration,
              '0003_access_credentials': accessCredentialsMigration,
              '0004_artifact_lifecycle': artifactLifecycleMigration,
              '0005_folder_snapshots': folderSnapshotsMigration,
            };
          },
        },
      });
      const migrated = await preShares.migrateToLatest();
      expect(migrated.error).toBeUndefined();

      await expect(migratePostgresToLatest(database)).resolves.toEqual([
        { migrationName: '0006_shares', status: 'Success' },
        { migrationName: '0007_artifact_deletion', status: 'Success' },
        { migrationName: '0008_workspaces', status: 'Success' },
        { migrationName: '0009_share_access_policies', status: 'Success' },
        { migrationName: '0010_permanent_public_shares', status: 'Success' },
        { migrationName: '0011_artifact_default_shares', status: 'Success' },
        { migrationName: '0012_comments', status: 'Success' },
        { migrationName: '0013_actor_display_names', status: 'Success' },
        { migrationName: '0014_workspace_deletion', status: 'Success' },
        { migrationName: '0015_artifact_retention', status: 'Success' },
        { migrationName: '0016_share_revision_access', status: 'Success' },
        { migrationName: '0017_html_preview_settings', status: 'Success' },
        { migrationName: '0018_share_comment_limit', status: 'Success' },
        { migrationName: '0019_live_artifacts', status: 'Success' },
        { migrationName: '0020_live_snapshots', status: 'Success' },
        { migrationName: '0021_live_restores', status: 'Success' },
        { migrationName: '0022_live_cleanup', status: 'Success' },
        { migrationName: '0023_live_edit_plans', status: 'Success' },
        { migrationName: '0024_live_retention', status: 'Success' },
        { migrationName: '0025_live_frozen_groups', status: 'Success' },
        { migrationName: '0026_live_frozen_slots', status: 'Success' },
        { migrationName: '0027_live_slot_freshness', status: 'Success' },
        { migrationName: '0028_credential_grants', status: 'Success' },
        { migrationName: '0029_human_live_grants', status: 'Success' },
        { migrationName: '0030_content_purge_indexes', status: 'Success' },
        { migrationName: '0031_comment_idempotency', status: 'Success' },
      ]);
      await sql`
        insert into shelf_actors (
          actor_id, installation_id, actor_kind, actor_name, auth_user_id,
          created_by_actor_id, created_at, disabled_at
        ) values (
          'actor-publisher', 'installation-main', 'service', 'publisher', null,
          null, '2026-08-17T11:00:00.000Z'::timestamptz, null
        )
      `.execute(database);
      const revisions = new PostgresRevisionRepository(database);
      for (const [artifactId, revisionId, character] of [
        ['art_AAAAAAAAAAAAAAAAAAAAAA', 'rev_AAAAAAAAAAAAAAAAAAAAAA', 'a'],
        ['art_BBBBBBBBBBBBBBBBBBBBBB', 'rev_BBBBBBBBBBBBBBBBBBBBBB', 'b'],
      ] as const) {
        const result = publish(artifactId, revisionId, character);
        await revisions.commitPublish({
          namespace: {
            installationId: result.installationId,
            workspaceId: result.workspaceId,
            actorId: 'actor-publisher',
            operation: 'file.publish',
            key: `publish-${character}`,
          },
          fingerprint: `publish-request/v1:sha256:${character.repeat(64)}`,
          result,
        });
      }

      await expect(
        sql`
          insert into shelf_shares (
            share_id, installation_id, workspace_id, artifact_id, visibility,
            target_mode, target_revision_id, created_by_actor_id, created_at,
            expires_at, revoked_at, revoked_by_actor_id
          ) values (
            'shr_CCCCCCCCCCCCCCCCCCCCCC', 'installation-main', 'workspace-main',
            'art_AAAAAAAAAAAAAAAAAAAAAA', 'unlisted', 'pinned',
            'rev_BBBBBBBBBBBBBBBBBBBBBB', 'actor-publisher',
            '2026-08-17T12:00:00.000Z'::timestamptz, null, null, null
          )
        `.execute(database),
      ).rejects.toMatchObject({ code: '23503' });

      await sql`
        insert into shelf_shares (
          share_id, installation_id, workspace_id, artifact_id, visibility,
          target_mode, target_revision_id, created_by_actor_id, created_at,
          expires_at, revoked_at, revoked_by_actor_id
        ) values (
          'shr_DDDDDDDDDDDDDDDDDDDDDD', 'installation-main', 'workspace-main',
          'art_AAAAAAAAAAAAAAAAAAAAAA', 'unlisted', 'latest', null,
          'actor-publisher', '2026-08-17T12:00:00.000Z'::timestamptz,
          null, null, null
        )
      `.execute(database);
      await expect(sharesMigration.down?.(database)).rejects.toThrow(
        'Cannot remove shares migration while shares exist.',
      );

      await sql`
        update shelf_shares
        set comment_policy = 'shared'
        where share_id = 'shr_DDDDDDDDDDDDDDDDDDDDDD'
      `.execute(database);
      await expect(commentsMigration.down?.(database)).rejects.toThrow(
        'Cannot remove comments migration while comment state exists.',
      );
      await sql`
        update shelf_shares
        set comment_policy = 'off'
        where share_id = 'shr_DDDDDDDDDDDDDDDDDDDDDD'
      `.execute(database);
      await sql`delete from shelf_shares`.execute(database);
      await commentsMigration.down?.(database);
      await permanentPublicSharesMigration.down?.(database);
      await shareAccessPoliciesMigration.down?.(database);
      await sharesMigration.down?.(database);
      const tables = await sql<{ shares: string | null; idempotency: string | null }>`
        select
          to_regclass('public.shelf_shares')::text as shares,
          to_regclass('public.shelf_share_idempotency')::text as idempotency
      `.execute(database);
      expect(tables.rows).toEqual([{ shares: null, idempotency: null }]);
    } finally {
      await database.destroy();
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      } finally {
        await admin.end();
      }
    }
  });
});
