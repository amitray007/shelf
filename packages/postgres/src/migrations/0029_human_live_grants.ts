import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const humanLiveGrantsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      insert into shelf_actor_grants (
        installation_id, actor_id, workspace_id, action, granted_by_actor_id, granted_at
      )
      select publish.installation_id, publish.actor_id, publish.workspace_id, live.action,
             publish.granted_by_actor_id, transaction_timestamp()
      from shelf_actor_grants as publish
      join shelf_actors as actor using (installation_id, actor_id)
      cross join (values ('live.edit'), ('live.push')) as live(action)
      where actor.actor_kind = 'human' and publish.action = 'file.publish'
      on conflict (installation_id, actor_id, workspace_id, action) do nothing
    `.execute(database);
  },

  async down(database: Kysely<unknown>): Promise<void> {
    // Existing and backfilled grants have the same shape. Refuse to lose either.
    await sql`
      do $$
      begin
        if exists (
          select 1
          from shelf_actor_grants as live
          join shelf_actor_grants as publish using (installation_id, actor_id, workspace_id)
          join shelf_actors as actor using (installation_id, actor_id)
          where actor.actor_kind = 'human'
            and publish.action = 'file.publish'
            and live.action in ('live.edit', 'live.push')
        ) then
          raise exception 'Cannot roll back the human live grant migration while those grants exist.';
        end if;
      end
      $$
    `.execute(database);
  },
};
