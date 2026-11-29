import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveEditPlansMigration: Migration = {
  async up(db) {
    await sql`
      alter table shelf_live_edit_operations
        add column plan text[],
        add column committed_sequence bigint;
      alter table shelf_live_edit_operation_archive
        add column plan text[],
        add column committed_sequence bigint
    `.execute(db);
  },
  async down(db) {
    await sql`
      alter table shelf_live_edit_operations
        drop column plan,
        drop column committed_sequence;
      alter table shelf_live_edit_operation_archive
        drop column plan,
        drop column committed_sequence
    `.execute(db);
  },
};
