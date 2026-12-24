import { randomBytes } from 'node:crypto';

import {
  CommentIdempotencyKeyUsedError,
  CommentSharePostLimitError,
  CommentThreadPostLimitError,
  commentParticipantId,
  decodeCommentThreadCursor,
  type StoredPublish,
} from '@shelf/core';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createPostgresDatabase,
  migratePostgresToLatest,
  PostgresCommentRepository,
  PostgresRevisionRepository,
} from '../src/index.js';
import { shareCommentLimitMigration } from '../src/migrations/0018_share_comment_limit.js';

const adminConnectionString = process.env.SHELF_TEST_POSTGRES_URL;
const databaseName = `shelf_comment_repo_test_${randomBytes(8).toString('hex')}`;
const databaseUrl =
  adminConnectionString === undefined ? undefined : new URL(adminConnectionString);
if (databaseUrl !== undefined) databaseUrl.pathname = `/${databaseName}`;
const connectionString = databaseUrl?.toString() ?? 'postgresql:///shelf_test_not_configured';
const describePostgres = adminConnectionString === undefined ? describe.skip : describe;

const ids = {
  main: {
    actor: 'actor-comment-main',
    artifact: 'art_comment_main',
    revision: 'rev_comment_main',
    share: 'shr_AAAAAAAAAAAAAAAAAAAAAA',
    workspace: 'workspace-main',
    installation: 'installation-main',
  },
  other: {
    actor: 'actor-comment-other',
    artifact: 'art_comment_other',
    revision: 'rev_comment_other',
    share: 'shr_BBBBBBBBBBBBBBBBBBBBBB',
    workspace: 'workspace-other',
    installation: 'installation-other',
  },
} as const;

function publish(scope: (typeof ids)['main'] | (typeof ids)['other']): StoredPublish {
  const character = scope.installation === ids.main.installation ? 'a' : 'b';
  return {
    apiVersion: 'v1',
    installationId: scope.installation,
    workspaceId: scope.workspace,
    artifactId: scope.artifact,
    revisionId: scope.revision,
    content: {
      contentId: `cnt_comment_${character}`,
      contentHash: `sha256:${character.repeat(64)}`,
      byteCount: 11,
    },
    originalFileName: 'comments.md',
    mediaType: 'text/markdown',
    provenance: {
      classification: 'direct-publish',
      observed: { actorId: scope.actor, operation: 'file.publish' },
    },
    publisherMetadata: {},
  };
}

async function createCommentShare(
  database: ReturnType<typeof createPostgresDatabase>,
  shareId: string,
) {
  const template = await database
    .selectFrom('shelf_shares')
    .selectAll()
    .where('share_id', '=', ids.main.share)
    .executeTakeFirstOrThrow();
  await database
    .insertInto('shelf_shares')
    .values({ ...template, share_id: shareId, comment_post_count: 0 })
    .execute();
}

async function seedReplies(
  database: ReturnType<typeof createPostgresDatabase>,
  shareId: string,
  threadId: string,
  count: number,
) {
  await database.transaction().execute(async (tx) => {
    await sql`
      insert into shelf_comment_posts (
        post_id, thread_id, installation_id, workspace_id, author_kind, actor_id, body, created_at
      ) select thread_id || '-seed-' || n, thread_id, installation_id, workspace_id,
        'actor', ${ids.main.actor}, 'Prior reply', created_at
      from shelf_comment_threads cross join generate_series(1, ${count}) as n
      where thread_id = ${threadId}
    `.execute(tx);
    await tx
      .updateTable('shelf_shares')
      .set((eb) => ({ comment_post_count: eb('comment_post_count', '+', count) }))
      .where('share_id', '=', shareId)
      .execute();
  });
}

function capPost(index: number, displayName = 'Ada', visitorKey = 'visitor-share-cap') {
  return {
    postId: `post-share-cap-${index}`,
    body: 'Review',
    author: {
      kind: 'visitor' as const,
      participantId: commentParticipantId('visitor', visitorKey),
      displayName,
    },
    visitorKey,
    actorId: null,
    createdAt: new Date(Date.parse('2026-10-29T00:00:00.000Z') + index * 1000).toISOString(),
    editedAt: null,
    deletedAt: null,
    hiddenAt: null,
  };
}

function capThread(index: number, shareId: string) {
  return {
    installationId: ids.main.installation,
    workspaceId: ids.main.workspace,
    artifactId: ids.main.artifact,
    shareId,
    threadId: `thread-share-cap-${index}`,
    revisionId: ids.main.revision,
    visibility: 'shared' as const,
    anchor: { kind: 'file' as const, revisionId: ids.main.revision },
    post: capPost(index),
  };
}

describePostgres('PostgresCommentRepository', () => {
  beforeAll(async () => {
    if (adminConnectionString === undefined) return;
    const admin = new Pool({ connectionString: adminConnectionString });
    try {
      await admin.query(`CREATE DATABASE ${databaseName}`);
    } finally {
      await admin.end();
    }
    const database = createPostgresDatabase({ connectionString });
    try {
      await migratePostgresToLatest(database);
      for (const scope of [ids.main, ids.other]) {
        await sql`
          insert into shelf_actors (
            actor_id, installation_id, actor_kind, actor_name, auth_user_id,
            created_by_actor_id, created_at, disabled_at
          ) values (
            ${scope.actor}, ${scope.installation}, 'service', ${scope.actor}, null,
            null, '2026-08-17T11:00:00.000Z'::timestamptz, null
          )
        `.execute(database);
        const revision = publish(scope);
        await new PostgresRevisionRepository(database).commitPublish({
          namespace: {
            installationId: scope.installation,
            workspaceId: scope.workspace,
            actorId: scope.actor,
            operation: 'file.publish',
            key: `comment-repository-${scope.installation}`,
          },
          fingerprint: `publish-request/v1:sha256:${scope.installation === ids.main.installation ? 'a' : 'b'}${'0'.repeat(63)}`,
          result: revision,
        });
        await sql`
          insert into shelf_shares (
            share_id, installation_id, workspace_id, artifact_id, visibility,
            target_mode, target_revision_id, created_by_actor_id, created_at,
            expires_at, revoked_at, revoked_by_actor_id, access_type, public_code,
            max_sessions, sessions_used, is_default, comment_policy
          ) values (
            ${scope.share}, ${scope.installation}, ${scope.workspace}, ${scope.artifact},
            'unlisted', 'latest', null, ${scope.actor},
            '2026-08-17T12:00:00.000Z'::timestamptz, null, null, null,
            'protected', null, null, 0, false, 'shared'
          )
        `.execute(database);
      }
    } finally {
      await database.destroy();
    }
  });

  afterAll(async () => {
    if (adminConnectionString === undefined) return;
    const admin = new Pool({ connectionString: adminConnectionString });
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  it('creates, scopes, mutates, summarizes, and bounds abuse cleanup', async () => {
    const database = createPostgresDatabase({ connectionString });
    const repository = new PostgresCommentRepository(database);
    const visitorKey = 'visitor-key-shared-across-installations';
    const visitor = {
      kind: 'visitor' as const,
      participantId: commentParticipantId('visitor', visitorKey),
      displayName: 'First name',
    };
    try {
      await repository.upsertVisitor({
        installationId: ids.main.installation,
        visitorKey,
        displayName: visitor.displayName,
        now: '2026-08-17T12:01:00.000Z',
      });
      await repository.upsertVisitor({
        installationId: ids.other.installation,
        visitorKey,
        displayName: 'Other installation',
        now: '2026-08-17T12:01:00.000Z',
      });
      const thread = await repository.createThread({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        artifactId: ids.main.artifact,
        shareId: ids.main.share,
        threadId: 'thread-comment-main',
        revisionId: ids.main.revision,
        visibility: 'shared',
        anchor: { kind: 'file', revisionId: ids.main.revision },
        post: {
          postId: 'post-comment-main',
          body: 'Please review this file.',
          author: visitor,
          visitorKey,
          actorId: null,
          createdAt: '2026-08-17T12:02:00.000Z',
          editedAt: null,
          deletedAt: null,
          hiddenAt: null,
        },
        abuse: {
          rotatingIpHash: 'ip-one',
          browser: 'browser-one',
          operatingSystem: 'os-one',
          expiresAt: '2026-08-18T12:02:00.000Z',
        },
      });
      expect(thread.posts).toHaveLength(1);
      await expect(
        repository.findThread({
          installationId: ids.other.installation,
          workspaceId: ids.main.workspace,
          threadId: thread.threadId,
        }),
      ).resolves.toBeUndefined();

      const reply = await repository.createReply({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        threadId: thread.threadId,
        post: {
          postId: 'post-comment-reply',
          body: 'I agree.',
          author: { kind: 'actor', participantId: 'actor:moderator', actorId: ids.main.actor },
          visitorKey: null,
          actorId: ids.main.actor,
          createdAt: '2026-08-17T12:03:00.000Z',
          editedAt: null,
          deletedAt: null,
          hiddenAt: null,
        },
        abuse: {
          rotatingIpHash: 'ip-two',
          browser: 'browser-two',
          operatingSystem: 'os-two',
          expiresAt: '2026-08-18T12:03:00.000Z',
        },
      });
      expect(reply.body).toBe('I agree.');
      await expect(
        repository.editPost({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          postId: reply.postId,
          body: 'I agree, updated.',
          editedAt: '2026-08-17T12:04:00.000Z',
        }),
      ).resolves.toMatchObject({ body: 'I agree, updated.' });
      await expect(
        repository.deletePost({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          postId: reply.postId,
          deletedAt: '2026-08-17T12:05:00.000Z',
        }),
      ).resolves.toMatchObject({ deletedAt: '2026-08-17T12:05:00.000Z' });
      await expect(
        repository.setThreadResolved({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          threadId: thread.threadId,
          resolvedAt: '2026-08-17T12:06:00.000Z',
          resolvedByActorId: ids.main.actor,
        }),
      ).resolves.toMatchObject({ resolvedByActorId: ids.main.actor });
      await expect(
        repository.editPost({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          postId: 'post-comment-main',
          body: 'should be rejected',
          editedAt: '2026-08-17T12:06:30.000Z',
        }),
      ).rejects.toThrow('resolved');

      await repository.upsertVisitor({
        installationId: ids.main.installation,
        visitorKey,
        displayName: 'Renamed visitor',
        now: '2026-08-17T12:07:00.000Z',
      });
      await expect(
        repository.findPost({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          postId: 'post-comment-main',
        }),
      ).resolves.toMatchObject({ author: { displayName: 'Renamed visitor' } });

      const summary = await repository.summarizeArtifacts({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        artifactIds: [ids.main.artifact, 'art_missing'],
      });
      expect(summary).toEqual([
        expect.objectContaining({
          artifactId: ids.main.artifact,
          participantCount: 2,
          openThreadCount: 0,
          openReplyCount: 0,
        }),
        expect.objectContaining({ artifactId: 'art_missing', participantCount: 0 }),
      ]);

      await expect(repository.cleanupExpiredAbuse('2026-08-19T00:00:00.000Z', 1)).resolves.toBe(1);
      const remaining = await sql<{ count: string }>`
        select count(*)::text as count
        from shelf_comment_posts
        where abuse_expires_at is not null
      `.execute(database);
      expect(remaining.rows[0]?.count).toBe('1');
      await expect(repository.cleanupExpiredAbuse('2026-08-19T00:00:00.000Z', 10)).resolves.toBe(1);
      await expect(
        repository.deletePost({
          installationId: ids.other.installation,
          workspaceId: ids.main.workspace,
          postId: 'post-comment-main',
          deletedAt: '2026-08-19T00:01:00.000Z',
        }),
      ).resolves.toBeUndefined();
      await expect(
        repository.deletePost({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          postId: 'post-comment-main',
          deletedAt: '2026-08-19T00:01:00.000Z',
        }),
      ).resolves.toMatchObject({
        postId: 'post-comment-main',
        deletedAt: '2026-08-19T00:01:00.000Z',
      });
      await expect(
        repository.findThread({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          threadId: thread.threadId,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await database.destroy();
    }
  });

  it('pages by latest activity and atomically caps replies at 100 posts', async () => {
    const database = createPostgresDatabase({ connectionString });
    const repository = new PostgresCommentRepository(database);
    const actor = {
      kind: 'actor' as const,
      participantId: 'actor:moderator',
      actorId: ids.main.actor,
    };
    const pagingShare = 'shr_CCCCCCCCCCCCCCCCCCCCCC';
    try {
      await sql`
        insert into shelf_shares (
          share_id, installation_id, workspace_id, artifact_id, visibility,
          target_mode, target_revision_id, created_by_actor_id, created_at,
          expires_at, revoked_at, revoked_by_actor_id, access_type, public_code,
          max_sessions, sessions_used, is_default, comment_policy
        ) values (
          ${pagingShare}, ${ids.main.installation}, ${ids.main.workspace}, ${ids.main.artifact},
          'unlisted', 'latest', null, ${ids.main.actor}, '2026-08-18T11:00:00.000Z'::timestamptz,
          null, null, null, 'protected', null, null, 0, false, 'shared'
        )
      `.execute(database);
      for (let index = 0; index < 3; index += 1) {
        await repository.createThread({
          installationId: ids.main.installation,
          workspaceId: ids.main.workspace,
          artifactId: ids.main.artifact,
          shareId: pagingShare,
          threadId: `thread-page-${index}`,
          revisionId: ids.main.revision,
          visibility: 'shared',
          anchor: { kind: 'file', revisionId: ids.main.revision },
          post: {
            postId: `post-page-${index}`,
            body: `page ${index}`,
            author: actor,
            visitorKey: null,
            actorId: ids.main.actor,
            createdAt: `2026-08-18T12:00:${String(index).padStart(2, '0')}.000Z`,
            editedAt: null,
            deletedAt: null,
            hiddenAt: null,
          },
        });
      }
      const first = await repository.listThreads({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        shareId: pagingShare,
        limit: 2,
      });
      expect(first.items.map((item) => item.threadId)).toEqual(['thread-page-2', 'thread-page-1']);
      expect(first.nextCursor).not.toBeNull();
      const second = await repository.listThreads({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        shareId: pagingShare,
        limit: 2,
        cursor: decodeCommentThreadCursor(first.nextCursor as string),
      });
      expect(second.items.map((item) => item.threadId)).toEqual(['thread-page-0']);

      const limitShare = 'shr_DDDDDDDDDDDDDDDDDDDDDD';
      const template = await database
        .selectFrom('shelf_shares')
        .selectAll()
        .where('share_id', '=', pagingShare)
        .executeTakeFirstOrThrow();
      await database
        .insertInto('shelf_shares')
        .values({ ...template, share_id: limitShare, comment_post_count: 0 })
        .execute();
      await repository.createThread({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        artifactId: ids.main.artifact,
        shareId: limitShare,
        threadId: 'thread-limit',
        revisionId: ids.main.revision,
        visibility: 'shared',
        anchor: { kind: 'file', revisionId: ids.main.revision },
        post: {
          postId: 'post-limit-0',
          body: 'limit',
          author: actor,
          visitorKey: null,
          actorId: ids.main.actor,
          createdAt: '2026-08-19T12:00:00.000Z',
          editedAt: null,
          deletedAt: null,
          hiddenAt: null,
        },
      });
      await seedReplies(database, limitShare, 'thread-limit', 98);
      const results = await Promise.allSettled(
        [99, 100].map((index) =>
          repository.createReply({
            installationId: ids.main.installation,
            workspaceId: ids.main.workspace,
            threadId: 'thread-limit',
            post: {
              postId: `post-limit-${index}`,
              body: `reply ${index}`,
              author: actor,
              visitorKey: null,
              actorId: ids.main.actor,
              createdAt: '2026-08-19T12:02:00.000Z',
              editedAt: null,
              deletedAt: null,
              hiddenAt: null,
            },
          }),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(
        results.filter(
          (result) =>
            result.status === 'rejected' && result.reason instanceof CommentThreadPostLimitError,
        ),
      ).toHaveLength(1);
    } finally {
      await database.destroy();
    }
  });
  it('atomically caps a share across connections before visitor writes and retains spent slots', async () => {
    const database = createPostgresDatabase({ connectionString });
    const otherDatabase = createPostgresDatabase({ connectionString });
    const repository = new PostgresCommentRepository(database);
    const other = new PostgresCommentRepository(otherDatabase);
    const shareId = 'shr_EEEEEEEEEEEEEEEEEEEEEE';
    const scope = { installationId: ids.main.installation, workspaceId: ids.main.workspace };
    try {
      await createCommentShare(database, shareId);
      await repository.createThread(capThread(0, shareId));
      // A failed insert must roll back its reserved slot and visitor changes.
      await expect(
        repository.createThread({
          ...capThread(0, shareId),
          post: capPost(200, 'Failed', 'visitor-failed-insert'),
        }),
      ).rejects.toThrow();
      expect(
        await database
          .selectFrom('shelf_comment_visitors')
          .select('visitor_key')
          .where('visitor_key', '=', 'visitor-failed-insert')
          .execute(),
      ).toEqual([]);
      await repository.createThread(capThread(1, shareId));
      await seedReplies(database, shareId, 'thread-share-cap-1', 97);
      const results = await Promise.allSettled([
        repository.createThread(capThread(99, shareId)),
        other.createReply({ ...scope, threadId: 'thread-share-cap-0', post: capPost(100) }),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        expect.objectContaining({ reason: expect.any(CommentSharePostLimitError) }),
      ]);
      const count = await database
        .selectFrom('shelf_comment_posts as posts')
        .innerJoin('shelf_comment_threads as threads', 'threads.thread_id', 'posts.thread_id')
        .where('threads.share_id', '=', shareId)
        .select(({ fn }) => fn.countAll().as('count'))
        .executeTakeFirstOrThrow();
      expect(Number(count.count)).toBe(100);
      for (const input of [capPost(101, 'Renamed'), capPost(102, 'New', 'visitor-after-cap')]) {
        await expect(
          other.createThread({ ...capThread(101, shareId), post: input }),
        ).rejects.toBeInstanceOf(CommentSharePostLimitError);
        await expect(
          other.createReply({ ...scope, threadId: 'thread-share-cap-1', post: input }),
        ).rejects.toBeInstanceOf(CommentSharePostLimitError);
      }
      expect(
        await database
          .selectFrom('shelf_comment_visitors')
          .select('visitor_key')
          .where('visitor_key', '=', 'visitor-after-cap')
          .execute(),
      ).toEqual([]);
      await expect(
        repository.findPost({ ...scope, postId: 'post-share-cap-1' }),
      ).resolves.toMatchObject({ author: { displayName: 'Ada' } });
      await repository.setPostHidden({
        ...scope,
        postId: 'post-share-cap-1',
        hiddenAt: capPost(0).createdAt,
      });
      await repository.deletePost({
        ...scope,
        postId: 'post-share-cap-0',
        deletedAt: capPost(0).createdAt,
      });
      await expect(other.createThread(capThread(103, shareId))).rejects.toBeInstanceOf(
        CommentSharePostLimitError,
      );
      expect(
        await database
          .selectFrom('shelf_shares')
          .select('comment_post_count')
          .where('share_id', '=', shareId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ comment_post_count: 100 });
      for (const index of [105, 106]) {
        const post = {
          ...capPost(index),
          author: {
            kind: 'actor' as const,
            participantId: commentParticipantId('actor', ids.main.actor),
            actorId: ids.main.actor,
          },
          visitorKey: null,
          actorId: ids.main.actor,
        };
        await expect(
          index === 105
            ? repository.createThread({ ...capThread(index, shareId), post })
            : repository.createReply({ ...scope, threadId: 'thread-share-cap-105', post }),
        ).resolves.toBeDefined();
      }
      expect(
        await database
          .selectFrom('shelf_shares')
          .select('comment_post_count')
          .where('share_id', '=', shareId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ comment_post_count: 100 });
      const otherShare = 'shr_FFFFFFFFFFFFFFFFFFFFFF';
      await createCommentShare(database, otherShare);
      await expect(other.createThread(capThread(104, otherShare))).resolves.toMatchObject({
        shareId: otherShare,
      });
    } finally {
      await otherDatabase.destroy();
      await database.destroy();
    }
  });

  it('writes and charges one post for concurrent creates with the same author key', async () => {
    const database = createPostgresDatabase({ connectionString });
    const otherDatabase = createPostgresDatabase({ connectionString });
    const repository = new PostgresCommentRepository(database);
    const other = new PostgresCommentRepository(otherDatabase);
    const shareId = 'shr_JJJJJJJJJJJJJJJJJJJJJJ';
    const scope = { installationId: ids.main.installation, workspaceId: ids.main.workspace };
    const idempotency = { key: 'retry-key', fingerprint: 'thread-request' };
    const replyIdempotency = { key: 'reply-key', fingerprint: 'reply-request' };
    const expectOneWinner = (results: Array<PromiseSettledResult<unknown>>) => {
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        expect.objectContaining({ reason: expect.any(CommentIdempotencyKeyUsedError) }),
      ]);
    };
    const postCount = () =>
      database
        .selectFrom('shelf_shares')
        .select('comment_post_count')
        .where('share_id', '=', shareId)
        .executeTakeFirstOrThrow();
    try {
      await createCommentShare(database, shareId);
      expectOneWinner(
        await Promise.allSettled([
          repository.createThread({ ...capThread(400, shareId), idempotency }),
          other.createThread({ ...capThread(401, shareId), idempotency }),
        ]),
      );
      const found = await repository.findIdempotentPost({
        ...scope,
        author: capPost(400),
        key: idempotency.key,
      });
      expect(found).toMatchObject({ fingerprint: idempotency.fingerprint });
      const threadId = found?.post.threadId as string;
      expectOneWinner(
        await Promise.allSettled([
          repository.createReply({
            ...scope,
            threadId,
            post: capPost(402),
            idempotency: replyIdempotency,
          }),
          other.createReply({
            ...scope,
            threadId,
            post: capPost(403),
            idempotency: replyIdempotency,
          }),
        ]),
      );
      expect(await postCount()).toEqual({ comment_post_count: 2 });

      await repository.createReply({
        ...scope,
        threadId,
        post: capPost(404, 'Grace', 'visitor-other-author'),
        idempotency: replyIdempotency,
      });
      expect(await postCount()).toEqual({ comment_post_count: 3 });
    } finally {
      await otherDatabase.destroy();
      await database.destroy();
    }
  });

  it('backfills existing hidden and deleted comments and preserves shares already above the cap', async () => {
    const database = createPostgresDatabase({ connectionString });
    const repository = new PostgresCommentRepository(database);
    const empty = 'shr_GGGGGGGGGGGGGGGGGGGGGG';
    const small = 'shr_HHHHHHHHHHHHHHHHHHHHHH';
    const over = 'shr_IIIIIIIIIIIIIIIIIIIIII';
    try {
      for (const shareId of [empty, small, over]) await createCommentShare(database, shareId);
      await repository.createThread(capThread(300, small));
      await repository.createReply({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        threadId: 'thread-share-cap-300',
        post: { ...capPost(301), deletedAt: capPost(301).createdAt },
      });
      await repository.setPostHidden({
        installationId: ids.main.installation,
        workspaceId: ids.main.workspace,
        postId: 'post-share-cap-300',
        hiddenAt: capPost(300).createdAt,
      });
      await repository.createThread(capThread(302, over));
      await shareCommentLimitMigration.down?.(database);
      await sql`
        insert into shelf_comment_posts (
          post_id, thread_id, installation_id, workspace_id, author_kind, actor_id, body, created_at
        ) select 'legacy-extra-' || index, 'thread-share-cap-302', ${ids.main.installation},
          ${ids.main.workspace}, 'actor', ${ids.main.actor}, 'Legacy comment', transaction_timestamp()
        from generate_series(1, 104) as index
      `.execute(database);
      await shareCommentLimitMigration.up(database);
      const shares = await database
        .selectFrom('shelf_shares')
        .select(['share_id', 'comment_post_count'])
        .where('share_id', 'in', [empty, small, over])
        .execute();
      expect(
        Object.fromEntries(shares.map((row) => [row.share_id, row.comment_post_count])),
      ).toEqual({ [empty]: 0, [small]: 2, [over]: 100 });
      const posts = await database
        .selectFrom('shelf_comment_posts')
        .select(({ fn }) => fn.countAll().as('count'))
        .where('thread_id', '=', 'thread-share-cap-302')
        .executeTakeFirstOrThrow();
      expect(Number(posts.count)).toBe(105);
      await expect(repository.createThread(capThread(303, over))).rejects.toBeInstanceOf(
        CommentSharePostLimitError,
      );
      await expect(repository.createThread(capThread(304, small))).resolves.toMatchObject({
        shareId: small,
      });
    } finally {
      await database.destroy();
    }
  });
});
