import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveCleanupMigration: Migration = {
  async up(database) {
    await sql`
      create table shelf_live_edit_operation_archive (
        like shelf_live_edit_operations including all,
        foreign key (artifact_id) references shelf_live_artifacts (artifact_id) on delete cascade
      );
      alter table shelf_live_edit_operations
        add column updated_at timestamptz not null default transaction_timestamp();
      create index shelf_live_edit_operations_cleanup
        on shelf_live_edit_operations (updated_at, artifact_id, actor_id, idempotency_key);
    `.execute(database);
  },
  async down(database) {
    await sql`
      insert into shelf_live_edit_operations (
        artifact_id, epoch, actor_id, idempotency_key, request_hash, committed_progress, status
      )
      select artifact_id, epoch, actor_id, idempotency_key, request_hash, committed_progress, status
      from shelf_live_edit_operation_archive;
      drop table shelf_live_edit_operation_archive;
      alter table shelf_live_edit_operations drop column updated_at;
    `.execute(database);
  },
};
