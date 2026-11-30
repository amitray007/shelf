import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const previousEventTypes = sql`
  'human-actor.created', 'access-credential.issued', 'access-credential.rotated',
  'access-credential.revoked', 'workspace.created', 'workspace.deleted'
`;

export const credentialGrantsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      create table shelf_credential_grants (
        credential_id text not null references shelf_access_credentials (credential_id),
        workspace_id text not null check (char_length(workspace_id) between 1 and 128),
        action text not null check (action in ('file.publish', 'revision.read', 'live.edit', 'live.push')),
        primary key (credential_id, workspace_id, action)
      )
    `.execute(database);
    await sql`
      insert into shelf_credential_grants (credential_id, workspace_id, action)
      select credential.credential_id, grant_row.workspace_id, grant_row.action
      from shelf_access_credentials as credential
      join shelf_actor_grants as grant_row using (installation_id, actor_id)
    `.execute(database);
    await sql`
      alter table shelf_auth_events
        drop constraint shelf_auth_events_type,
        add constraint shelf_auth_events_type check (
          event_type in (${previousEventTypes}, 'access-credential.grants-updated')
        )
    `.execute(database);
    await sql`
      create index shelf_auth_events_credential_grants_idx
      on shelf_auth_events (credential_id, event_sequence desc)
      where event_type = 'access-credential.grants-updated'
    `.execute(database);
  },

  async down(database: Kysely<unknown>): Promise<void> {
    await sql`
      do $$
      begin
        if exists (
          select 1 from shelf_auth_events where event_type = 'access-credential.grants-updated'
        ) then
          raise exception 'Cannot restore actor-wide grants after credential permissions changed.';
        end if;
      end
      $$
    `.execute(database);
    await sql`drop index shelf_auth_events_credential_grants_idx`.execute(database);
    await sql`
      alter table shelf_auth_events
        drop constraint shelf_auth_events_type,
        add constraint shelf_auth_events_type check (event_type in (${previousEventTypes}))
    `.execute(database);
    await sql`drop table shelf_credential_grants`.execute(database);
  },
};
