import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveRestoresMigration: Migration = {
  async up(database) {
    await sql`
      create table shelf_live_restores (
        artifact_id text not null references shelf_live_artifacts (artifact_id) on delete cascade,
        actor_id text not null,
        idempotency_key text not null,
        source_revision_id text not null,
        revision_id text not null,
        epoch integer not null check (epoch > 0),
        primary key (artifact_id, actor_id, idempotency_key)
      )
    `.execute(database);
  },
  async down(database) {
    await sql`drop table shelf_live_restores`.execute(database);
  },
};
