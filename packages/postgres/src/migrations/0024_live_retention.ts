import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

async function shiftDeadlines(database: Kysely<unknown>, days: string): Promise<void> {
  await sql`
    update shelf_artifacts as artifact
    set auto_trash_at = auto_trash_at + ${days}::interval
    where kind = 'live' and deleted_at is null and auto_trash_at is not null
      and not exists (
        select 1 from shelf_artifact_recovery_idempotency as recovery
        where recovery.artifact_id = artifact.artifact_id
          and recovery.installation_id = artifact.installation_id
          and recovery.workspace_id = artifact.workspace_id
          and artifact.auto_trash_at = recovery.created_at + interval '7 days'
      )
  `.execute(database);
}

export const liveRetentionMigration: Migration = {
  up: (database) => shiftDeadlines(database, '30 days'),
  down: (database) => shiftDeadlines(database, '-30 days'),
};
