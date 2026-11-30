import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveSlotFreshnessMigration: Migration = {
  async up(database) {
    await sql`
      alter table shelf_live_slots add column stale_after_seconds integer
        check (stale_after_seconds between 60 and 7776000)
    `.execute(database);
  },
  async down(database) {
    await sql`alter table shelf_live_slots drop column stale_after_seconds`.execute(database);
  },
};
