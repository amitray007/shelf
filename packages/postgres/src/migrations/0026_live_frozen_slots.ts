import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const liveFrozenSlotsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    // Existing frozen groups have no recorded versions and keep the legacy seal behavior.
    await sql`
      alter table shelf_live_groups add column frozen_slots jsonb
        check (frozen_slots is null or (frozen and sealed_at is null and jsonb_typeof(frozen_slots) = 'array'))
    `.execute(database);
  },
  async down(database: Kysely<unknown>): Promise<void> {
    await sql`alter table shelf_live_groups drop column frozen_slots`.execute(database);
  },
};
