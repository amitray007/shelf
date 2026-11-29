import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveFrozenGroupsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table shelf_live_groups
        add column frozen boolean not null default false,
        add column frozen_board_state bytea check (octet_length(frozen_board_state) <= 10485760);
      drop index shelf_live_groups_open;
      create unique index shelf_live_groups_open on shelf_live_groups (artifact_id)
        where sealed_at is null and not frozen;
      create index shelf_live_groups_frozen on shelf_live_groups (artifact_id, through_sequence)
        where sealed_at is null and frozen;
    `.execute(database);
  },
  async down(database: Kysely<unknown>): Promise<void> {
    await sql`
      drop index shelf_live_groups_frozen;
      drop index shelf_live_groups_open;
      create unique index shelf_live_groups_open on shelf_live_groups (artifact_id)
        where sealed_at is null;
      alter table shelf_live_groups drop column frozen_board_state, drop column frozen;
    `.execute(database);
  },
};
