import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveSnapshotsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table shelf_live_groups add column through_sequence bigint
        check (through_sequence between 1 and 9007199254740991);
      alter table shelf_live_steps add column first_sequence bigint
        check (first_sequence between 1 and 9007199254740991);
      create index shelf_live_groups_sequence
        on shelf_live_groups (artifact_id, epoch, through_sequence desc)
        where through_sequence is not null;

      create table shelf_live_expired_slot_keys (
        artifact_id text not null,
        slot_name text not null,
        actor_id text not null,
        idempotency_key text not null,
        request_hash text not null,
        primary key (artifact_id, slot_name, actor_id, idempotency_key),
        foreign key (artifact_id, slot_name) references shelf_live_slots on delete cascade
      );

      create table shelf_live_assets (
        artifact_id text not null references shelf_live_artifacts on delete cascade,
        path text not null check (path like 'assets/%'),
        media_type text not null,
        content_id text not null,
        content_hash text not null check (content_hash ~ '^sha256:[a-f0-9]{64}$'),
        byte_count bigint not null check (byte_count >= 0),
        primary key (artifact_id, path)
      );
      create index shelf_live_assets_content on shelf_live_assets (content_id);
    `.execute(database);
  },
  async down(database: Kysely<unknown>): Promise<void> {
    await sql`
      drop table shelf_live_assets, shelf_live_expired_slot_keys;
      drop index shelf_live_groups_sequence;
      alter table shelf_live_steps drop column first_sequence;
      alter table shelf_live_groups drop column through_sequence;
    `.execute(database);
  },
};
