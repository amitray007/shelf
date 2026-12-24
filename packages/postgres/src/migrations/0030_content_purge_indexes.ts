import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const contentPurgeIndexesMigration: Migration = {
  async up(database) {
    await sql`
      create index shelf_revisions_content on shelf_revisions (content_id)
    `.execute(database);
    await sql`
      create index shelf_revision_entries_content on shelf_revision_entries (content_id)
        where content_id is not null
    `.execute(database);
    await sql`drop index shelf_content_purge_queue_order_idx`.execute(database);
    await sql`
      create index shelf_content_purge_queue_order_idx
      on shelf_content_purge_queue (last_attempt_at nulls first, queued_at, content_id)
    `.execute(database);
  },
  async down(database) {
    await sql`drop index shelf_content_purge_queue_order_idx`.execute(database);
    await sql`
      create index shelf_content_purge_queue_order_idx
      on shelf_content_purge_queue (queued_at, content_id)
    `.execute(database);
    await sql`drop index shelf_revision_entries_content`.execute(database);
    await sql`drop index shelf_revisions_content`.execute(database);
  },
};
