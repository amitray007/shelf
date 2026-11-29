import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

const fileOrFolderRevision = sql`
  (kind = 'file' and total_byte_count = byte_count and file_count = 1)
  or (
    kind = 'folder' and total_byte_count >= 0 and file_count between 0 and 1000
    and media_type = 'application/vnd.shelf.folder-manifest+json'
  )
`;

export const liveArtifactsMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table shelf_artifacts
        drop constraint shelf_artifacts_kind,
        add constraint shelf_artifacts_kind check (kind in ('file', 'folder', 'live')),
        add constraint shelf_artifacts_id_kind unique (artifact_id, kind);
      alter table shelf_revisions
        drop constraint shelf_revisions_kind_shape,
        add constraint shelf_revisions_kind_shape check (
          ${fileOrFolderRevision} or (
            kind = 'live' and total_byte_count >= 0 and file_count between 1 and 1000
            and media_type = 'application/vnd.shelf.live-snapshot+json'
          )
        );
      alter table shelf_actor_grants
        drop constraint shelf_actor_grants_action,
        add constraint shelf_actor_grants_action
          check (action in ('file.publish', 'revision.read', 'live.edit', 'live.push'));
    `.execute(database);

    await sql`
      create table shelf_live_artifacts (
        artifact_id text primary key,
        kind text not null default 'live' check (kind = 'live'),
        live_type text not null check (live_type in ('doc', 'sheet', 'slides', 'data', 'board')),
        edit_mode text not null default 'open' check (edit_mode in ('open', 'locked')),
        engine_version text not null check (length(engine_version) > 0),
        epoch integer not null default 1 check (epoch > 0),
        foreign key (artifact_id, kind) references shelf_artifacts (artifact_id, kind) on delete cascade
      );

      create table shelf_live_state (
        artifact_id text primary key references shelf_live_artifacts on delete cascade,
        epoch integer not null check (epoch > 0),
        state bytea not null check (octet_length(state) <= 10485760),
        committed_sequence bigint not null default 0 check (committed_sequence between 0 and 9007199254740991),
        compacted_through_sequence bigint not null default 0
          check (compacted_through_sequence between 0 and committed_sequence),
        updated_at timestamptz not null default transaction_timestamp()
      );

      create table shelf_live_updates (
        artifact_id text not null references shelf_live_artifacts on delete cascade,
        epoch integer not null check (epoch > 0),
        sequence bigint not null check (sequence > 0),
        actor_id text not null,
        "update" bytea not null,
        created_at timestamptz not null default transaction_timestamp(),
        primary key (artifact_id, epoch, sequence)
      );

      create table shelf_live_edit_operations (
        artifact_id text not null references shelf_live_artifacts on delete cascade,
        epoch integer not null check (epoch > 0),
        actor_id text not null,
        idempotency_key text not null,
        request_hash text not null,
        committed_progress integer not null default 0 check (committed_progress >= 0),
        status text not null default 'pending' check (status in ('pending', 'complete', 'conflict')),
        primary key (artifact_id, actor_id, idempotency_key)
      );

      create table shelf_live_groups (
        group_id text primary key,
        artifact_id text not null references shelf_live_artifacts on delete cascade,
        epoch integer not null check (epoch > 0),
        opened_at timestamptz not null,
        last_edit_at timestamptz not null check (last_edit_at >= opened_at),
        sealed_at timestamptz check (sealed_at >= last_edit_at),
        sealed_revision_id text references shelf_revisions on delete set null,
        check (sealed_revision_id is null or sealed_at is not null)
      );
      create unique index shelf_live_groups_open on shelf_live_groups (artifact_id) where sealed_at is null;
      create index shelf_live_groups_history on shelf_live_groups (artifact_id, epoch, opened_at);
      create index shelf_live_groups_revision on shelf_live_groups (sealed_revision_id)
        where sealed_revision_id is not null;

      create table shelf_live_steps (
        step_id text primary key,
        group_id text not null references shelf_live_groups on delete cascade,
        actor_id text not null,
        started_at timestamptz not null,
        ended_at timestamptz not null check (ended_at >= started_at)
      );
      create index shelf_live_steps_order on shelf_live_steps (group_id, started_at, step_id);

      create table shelf_live_slots (
        artifact_id text not null references shelf_live_artifacts on delete cascade,
        slot_name text not null check (slot_name ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
        schema jsonb not null check (jsonb_typeof(schema) = 'object'),
        mode text not null check (mode in ('replace', 'append')),
        row_cap integer not null default 10000 check (row_cap > 0),
        retain_versions integer not null default 50 check (retain_versions > 0),
        primary key (artifact_id, slot_name)
      );

      create table shelf_live_slot_versions (
        artifact_id text not null,
        slot_name text not null,
        version bigint not null check (version between 1 and 9007199254740991),
        actor_id text not null,
        idempotency_key text not null,
        request_hash text not null,
        inline_rows jsonb,
        content_id text,
        content_hash text,
        byte_count bigint,
        row_count integer not null check (row_count >= 0),
        created_at timestamptz not null default transaction_timestamp(),
        primary key (artifact_id, slot_name, version),
        unique (artifact_id, slot_name, actor_id, idempotency_key),
        foreign key (artifact_id, slot_name) references shelf_live_slots on delete cascade,
        check (
          (inline_rows is not null and jsonb_typeof(inline_rows) = 'array'
            and content_id is null and content_hash is null and byte_count is null)
          or (inline_rows is null and content_id is not null and content_hash is not null
            and content_hash ~ '^sha256:[a-f0-9]{64}$' and byte_count is not null and byte_count > 0)
        )
      );
      create index shelf_live_slot_versions_content on shelf_live_slot_versions (content_id)
        where content_id is not null;
    `.execute(database);
  },

  async down(database: Kysely<unknown>): Promise<void> {
    await sql`
      do $$
      begin
        if exists (select 1 from shelf_artifacts where kind = 'live')
          or exists (select 1 from shelf_actor_grants where action in ('live.edit', 'live.push')) then
          raise exception 'Cannot remove live artifacts migration while live artifacts or grants exist.';
        end if;
      end
      $$;
      drop table shelf_live_slot_versions, shelf_live_slots, shelf_live_steps, shelf_live_groups,
        shelf_live_edit_operations, shelf_live_updates, shelf_live_state, shelf_live_artifacts;
      alter table shelf_revisions
        drop constraint shelf_revisions_kind_shape,
        add constraint shelf_revisions_kind_shape check (${fileOrFolderRevision});
      alter table shelf_artifacts
        drop constraint shelf_artifacts_id_kind,
        drop constraint shelf_artifacts_kind,
        add constraint shelf_artifacts_kind check (kind in ('file', 'folder'));
      alter table shelf_actor_grants
        drop constraint shelf_actor_grants_action,
        add constraint shelf_actor_grants_action check (action in ('file.publish', 'revision.read'));
    `.execute(database);
  },
};
