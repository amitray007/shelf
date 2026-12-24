import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const commentIdempotencyMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table shelf_comment_posts
        add column idempotency_key text,
        add column idempotency_fingerprint text,
        add constraint shelf_comment_posts_idempotency check (
          (idempotency_key is null) = (idempotency_fingerprint is null)
          and (idempotency_key is null or char_length(idempotency_key) between 1 and 128)
        )
    `.execute(database);
    await sql`
      create unique index shelf_comment_posts_idempotency_idx
        on shelf_comment_posts (
          installation_id, workspace_id, author_kind, coalesce(visitor_key, actor_id), idempotency_key
        )
        where idempotency_key is not null
    `.execute(database);
  },

  async down(database: Kysely<unknown>): Promise<void> {
    await sql`drop index shelf_comment_posts_idempotency_idx`.execute(database);
    await sql`
      alter table shelf_comment_posts
        drop constraint shelf_comment_posts_idempotency,
        drop column idempotency_fingerprint,
        drop column idempotency_key
    `.execute(database);
  },
};
