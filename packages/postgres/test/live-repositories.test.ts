import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  createFolderEntryContentService,
  createFolderTreeService,
  createLiveGroupingService,
  createLiveRestoreService,
  createLiveSealer,
  createRevisionComparisonService,
  createShareAccessService,
  createShareResolutionService,
  ShelfCoreError,
  type StoredShare,
  type ContentReader,
  type ContentStore,
  type LiveSnapshotSource,
} from '@shelf/core';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sealAllLiveGroups } from '../../../apps/api/src/operator/live.js';
import { withDeadline } from '../../../apps/api/src/live/engines/yjs/journal.js';
import {
  cleanupLiveHistory,
  createPostgresDatabase,
  createPostgresLiveInitialSeal,
  createPostgresLiveArtifacts,
  createPostgresLiveRepositories,
  createPostgresMigrator,
  migratePostgresToLatest,
  PostgresReferencedContentInventory,
  PostgresRevisionRepository,
  PostgresShareRepository,
} from '../src/index.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const describePostgres = adminUrl === undefined ? describe.skip : describe;

describePostgres('live repositories', () => {
  const databaseName = `shelf_live_${randomBytes(8).toString('hex')}`;
  const target = new URL(adminUrl ?? 'postgres://localhost/postgres');
  target.pathname = `/${databaseName}`;
  const admin = new Pool({ connectionString: adminUrl });
  const database = createPostgresDatabase({ connectionString: target.toString() });
  const repos = createPostgresLiveRepositories(database);
  let created = false;

  beforeAll(async () => {
    await admin.query(`create database ${databaseName}`);
    created = true;
    const migrator = createPostgresMigrator(database);
    const result = await migrator.migrateTo('0018_share_comment_limit');
    if (result.error !== undefined) throw result.error;
    await insertArtifact('preexisting', 'file');
    const liveMigrations = await migrator.migrateTo('0023_live_edit_plans');
    if (liveMigrations.error !== undefined) throw liveMigrations.error;
    expect(liveMigrations.results).toEqual([
      { migrationName: '0019_live_artifacts', status: 'Success', direction: 'Up' },
      { migrationName: '0020_live_snapshots', status: 'Success', direction: 'Up' },
      { migrationName: '0021_live_restores', status: 'Success', direction: 'Up' },
      { migrationName: '0022_live_cleanup', status: 'Success', direction: 'Up' },
      { migrationName: '0023_live_edit_plans', status: 'Success', direction: 'Up' },
    ]);
    await insertArtifact('legacy-live-deadline');
    await sql`
      update shelf_artifacts set auto_trash_at = '2026-09-01T00:00:00Z'
      where artifact_id in ('legacy-live-deadline', 'preexisting')
    `.execute(database);
    await expect(migratePostgresToLatest(database)).resolves.toEqual([
      { migrationName: '0024_live_retention', status: 'Success' },
      { migrationName: '0025_live_frozen_groups', status: 'Success' },
      { migrationName: '0026_live_frozen_slots', status: 'Success' },
      { migrationName: '0027_live_slot_freshness', status: 'Success' },
      { migrationName: '0028_credential_grants', status: 'Success' },
      { migrationName: '0029_human_live_grants', status: 'Success' },
      { migrationName: '0030_content_purge_indexes', status: 'Success' },
      { migrationName: '0031_comment_idempotency', status: 'Success' },
    ]);
  });

  afterAll(async () => {
    await database.destroy();
    try {
      if (created) await admin.query(`drop database ${databaseName}`);
    } finally {
      await admin.end();
    }
  });

  async function insertArtifact(
    artifactId: string,
    kind: 'live' | 'file' = 'live',
    installationId = 'installation',
  ) {
    await sql`
      insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id)
      values (${artifactId}, ${kind}, 'Example', 'workspace', ${installationId})
    `.execute(database);
  }

  async function initialize(
    artifactId: string,
    liveType: 'doc' | 'board' | 'sheet' = 'doc',
    installationId?: string,
  ) {
    await insertArtifact(artifactId, 'live', installationId);
    await repos.initialize({
      artifactId,
      liveType,
      editMode: 'open',
      engineVersion: 'fixture-1',
      state: Buffer.from('initial'),
    });
    return { artifactId, epoch: 1 };
  }

  it('adds and removes the optional threshold while retaining legacy slot data', async () => {
    const { artifactId } = await initialize('slot-freshness-migration');
    const slot = { artifactId, slotName: 'metrics', schema: {}, mode: 'replace' as const };
    await repos.declareSlot({ ...slot, staleAfter: 60 });
    const migrator = createPostgresMigrator(database);
    try {
      const down = await migrator.migrateTo('0026_live_frozen_slots');
      expect(down.error).toBeUndefined();
      expect(down.results).toEqual([
        { migrationName: '0031_comment_idempotency', status: 'Success', direction: 'Down' },
        { migrationName: '0030_content_purge_indexes', status: 'Success', direction: 'Down' },
        { migrationName: '0029_human_live_grants', status: 'Success', direction: 'Down' },
        { migrationName: '0028_credential_grants', status: 'Success', direction: 'Down' },
        { migrationName: '0027_live_slot_freshness', status: 'Success', direction: 'Down' },
      ]);
      expect(
        (
          await sql`select slot_name from shelf_live_slots where artifact_id = ${artifactId}`.execute(
            database,
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await sql`select 1 from information_schema.columns where table_name = 'shelf_live_slots'
          and column_name = 'stale_after_seconds'`.execute(database)
        ).rows,
      ).toHaveLength(0);
    } finally {
      await expect(migratePostgresToLatest(database)).resolves.toEqual([
        { migrationName: '0027_live_slot_freshness', status: 'Success' },
        { migrationName: '0028_credential_grants', status: 'Success' },
        { migrationName: '0029_human_live_grants', status: 'Success' },
        { migrationName: '0030_content_purge_indexes', status: 'Success' },
        { migrationName: '0031_comment_idempotency', status: 'Success' },
      ]);
    }
    await expect(repos.getSlot(slot)).resolves.toMatchObject({ ...slot, staleAfter: null });
    await expect(repos.declareSlot({ ...slot, staleAfter: 59 })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(repos.declareSlot({ ...slot, staleAfter: 7_776_001 })).rejects.toMatchObject({
      code: '23514',
    });
  });

  function lifecycle(
    options: {
      slots?: { slotName: string; version: number }[];
      assets?: string[];
      exportText?: string;
      onError?: (error: unknown) => void;
      beforeSnapshot?: () => Promise<void>;
      maxWindowMs?: number;
    } = {},
  ) {
    const stored = new Map<string, Buffer>();
    const prefix = randomBytes(8).toString('hex');
    let nextObject = 0;
    const storage: ContentStore & ContentReader = {
      async stage(content) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of content) chunks.push(chunk);
        const stageId = `sealed-${prefix}-${nextObject++}`;
        stored.set(stageId, Buffer.concat(chunks));
        return { stageId };
      },
      async discard({ stageId }) {
        stored.delete(stageId);
      },
      async seal({ stageId }, descriptor) {
        const bytes = stored.get(stageId);
        expect(bytes?.byteLength).toBe(descriptor.byteCount);
        expect(
          `sha256:${createHash('sha256')
            .update(bytes ?? '')
            .digest('hex')}`,
        ).toBe(descriptor.contentHash);
        return { ...descriptor, contentId: stageId };
      },
      async deleteSealed(contentId) {
        stored.delete(contentId);
      },
      async *read({ contentId }) {
        const bytes = stored.get(contentId);
        if (bytes === undefined) throw new Error('Content was not found.');
        yield bytes;
      },
    };
    const source: LiveSnapshotSource = {
      slotNames: () => options.slots?.map(({ slotName }) => slotName) ?? [],
      async snapshot({ state, tail, sequence }) {
        await options.beforeSnapshot?.();
        expect(tail.every((entry) => entry.sequence <= sequence)).toBe(true);
        const bytes = tail.at(-1)?.update ?? state.state;
        return {
          state: bytes,
          content: Buffer.from(
            JSON.stringify({ text: options.exportText ?? Buffer.from(bytes).toString() }),
          ),
          assets: options.assets ?? [],
          slots: options.slots ?? [],
        };
      },
    };
    let clock = 0;
    const jobs = new Map<() => Promise<void>, number>();
    const now = () => new Date(clock);
    const dependencies = { source, contentReader: storage, contentStore: storage };
    const sealer = createLiveSealer(dependencies);
    const grouping = createLiveGroupingService({
      repositories: repos,
      sealer,
      now,
      ...(options.maxWindowMs === undefined
        ? {}
        : { options: { maxWindowMs: options.maxWindowMs } }),
      schedule(delay, run) {
        jobs.set(run, clock + delay);
        return () => {
          jobs.delete(run);
        };
      },
      onError:
        options.onError ??
        ((error) => {
          throw error;
        }),
    });
    async function advance(seconds: number) {
      const targetTime = seconds * 1000;
      for (;;) {
        const next = [...jobs].toSorted((a, b) => a[1] - b[1])[0];
        if (next === undefined || next[1] > targetTime) break;
        const [job, time] = next;
        jobs.delete(job);
        clock = time;
        await job();
      }
      clock = targetTime;
    }
    async function append(
      key: { artifactId: string; epoch: number },
      atSeconds: number,
      actorId: string,
      value: string,
      board = false,
      timeoutMs?: number,
    ) {
      await advance(atSeconds);
      const update = { ...key, actorId, at: now() };
      const commit = (signal?: AbortSignal) =>
        repos.transaction(key.artifactId, async (transaction) => {
          if (board) await grouping.prepareUpdate(transaction, update);
          const prior = await transaction.lastGroupedSequence(key);
          const committed = board
            ? await transaction.commitSnapshot({
                ...key,
                expectedSequence: prior,
                state: Buffer.from(value),
              })
            : await transaction.append({ ...update, update: Buffer.from(value) });
          await grouping.recordUpdate(transaction, { ...update, sequence: committed });
          signal?.throwIfAborted();
          return committed;
        });
      const sequence =
        timeoutMs === undefined
          ? await commit()
          : await withDeadline(timeoutMs, new Error('Edit deadline expired.'), commit);
      await grouping.onCommittedUpdate({ ...update, sequence });
      return sequence;
    }
    return { ...dependencies, advance, append, grouping, sealer, now, stored };
  }

  async function history(artifactId: string) {
    const result = await sql<{
      revision_id: string;
      source_revision_id: string | null;
      contributor_ids: string;
    }>`
      select revision_id, source_revision_id, publisher_metadata ->> 'liveContributors' as contributor_ids
      from shelf_revisions where artifact_id = ${artifactId} order by revision_number
    `.execute(database);
    return result.rows;
  }

  it('seals F3 idle groups and AE2 contributors, then seals a board before an actor handoff', async () => {
    const key = await initialize('group-examples', 'board');
    const live = lifecycle();
    await live.append(key, 0, 'owner', 'a', true);
    await live.append(key, 20, 'owner', 'ab', true);
    await live.append(key, 45, 'owner', 'abc', true);
    await live.advance(164);
    expect(await history(key.artifactId)).toHaveLength(0);
    const group = await repos.getOpenGroup(key.artifactId);
    await live.advance(165);
    expect(await history(key.artifactId)).toHaveLength(1);
    expect(await repos.listSteps(group?.groupId ?? '')).toMatchObject([
      { actorId: 'owner', startedAt: new Date(0), endedAt: new Date(45_000) },
    ]);
    await live.append(key, 230, 'owner', 'abcd', true);
    await live.append(key, 238, 'agent', 'abcde', true);
    await live.append(key, 253, 'owner', 'abcdef', true);
    await live.advance(253);
    const revisions = await history(key.artifactId);
    expect(revisions.map(({ contributor_ids }) => JSON.parse(contributor_ids))).toEqual([
      ['owner'],
      ['owner', 'agent'],
    ]);
    const second = await repos.readLiveSnapshot(key.artifactId, revisions[1]?.revision_id ?? '');
    const engineState = second?.entries.find(({ path }) => path === 'state.bin');
    expect(live.stored.get(engineState?.content.contentId ?? '')?.toString()).toBe('abcde');
    expect(second?.steps?.map(({ actorId }) => actorId)).toEqual(['owner', 'agent']);
    await live.grouping.lastEditorDisconnected(key);
    expect(await history(key.artifactId)).toHaveLength(3);
  });

  it.each(['doc', 'board'] as const)(
    'commits a %s edit while an automatic seal exceeds its write deadline',
    async (type) => {
      const key = await initialize(`slow-seal-${type}`, type);
      const board = type === 'board';
      const queued = Promise.withResolvers<undefined>();
      const live = lifecycle({
        async beforeSnapshot() {
          queued.resolve(undefined);
          await sleep(950);
        },
      });
      await live.append(key, 0, 'first', 'before', board);
      await expect(live.append(key, 15, 'second', 'after', board, 800)).resolves.toBe(2);
      const sealing = live.advance(15);
      try {
        await queued.promise;
        await expect(live.append(key, 15, 'second', 'while sealing', board, 800)).resolves.toBe(3);
        expect(await history(key.artifactId)).toEqual([]);
      } finally {
        await sealing;
      }
      const revisions = await history(key.artifactId);
      expect(revisions).toHaveLength(1);
      const sealed = await repos.readLiveSnapshot(key.artifactId, revisions[0]?.revision_id ?? '');
      const state = sealed?.entries.find(({ path }) => path === 'state.bin');
      expect(live.stored.get(state?.content.contentId ?? '')?.toString()).toBe('before');
      await live.grouping.checkpoint(key);
      expect(await history(key.artifactId)).toHaveLength(2);
    },
  );

  it('keeps edits in separate revisions when a background seal fails', async () => {
    const key = await initialize('inline-seal-rollback', 'board');
    const errors: unknown[] = [];
    const failure = new Error('Storage failed during seal.');
    let fail = true;
    const live = lifecycle({
      onError: (error) => errors.push(error),
      async beforeSnapshot() {
        if (fail) throw failure;
      },
    });

    await live.append(key, 0, 'first', 'before', true);
    await expect(live.append(key, 15, 'second', 'after', true)).resolves.toBe(2);
    await live.advance(15);
    expect(errors).toEqual([failure]);
    expect(await history(key.artifactId)).toEqual([]);
    expect(await repos.getOpenGroup(key.artifactId)).toMatchObject({ throughSequence: 2 });
    expect((await repos.readState(key.artifactId))?.state.state.toString()).toBe('after');
    fail = false;
    await expect(live.grouping.checkpoint(key)).resolves.toEqual(expect.any(String));
    expect(await history(key.artifactId)).toHaveLength(2);
  });

  it('lets an edit repair the latest legacy group after a snapshot size error', async () => {
    const key = await initialize('legacy-oversized-group', 'sheet');
    const errors: unknown[] = [];
    const live = lifecycle({
      onError: (error) => errors.push(error),
      async beforeSnapshot() {
        if ((await repos.readState(key.artifactId))?.state.committedSequence === 1) {
          throw new ShelfCoreError(
            'LIVE_STATE_TOO_LARGE',
            'Remove a slot binding before sealing.',
            {
              retryable: false,
            },
          );
        }
      },
    });
    await live.append(key, 0, 'legacy-writer', 'oversized');
    await expect(live.grouping.checkpoint(key)).rejects.toMatchObject({
      code: 'LIVE_STATE_TOO_LARGE',
    });
    expect(errors).toHaveLength(1);
    expect(await repos.getOpenGroup(key.artifactId)).toBeUndefined();
    expect(await repos.getFrozenGroup(key.artifactId)).toMatchObject({ throughSequence: 1 });
    await expect(live.append(key, 15, 'repairer', 'repaired')).resolves.toBe(2);
    await expect(live.grouping.checkpoint(key)).resolves.toEqual(expect.any(String));
    expect(
      (await history(key.artifactId)).map(({ contributor_ids }) => JSON.parse(contributor_ids)),
    ).toEqual([['legacy-writer', 'repairer']]);
  });

  it('lets the first writer repair an oversized orphan after startup', async () => {
    const installationId = 'oversized-orphan-installation';
    const key = await initialize('legacy-oversized-orphan', 'sheet', installationId);
    const prior = lifecycle();
    await prior.append(key, 0, 'legacy-writer', 'oversized');
    prior.grouping.close();
    const errors: unknown[] = [];
    const live = lifecycle({
      onError: (error) => errors.push(error),
      async beforeSnapshot() {
        if ((await repos.readState(key.artifactId))?.state.committedSequence === 1) {
          throw new ShelfCoreError(
            'LIVE_STATE_TOO_LARGE',
            'Remove a slot binding before sealing.',
            {
              retryable: false,
            },
          );
        }
      },
    });
    await expect(live.grouping.sweepOrphans(installationId)).resolves.toEqual([]);
    await expect(live.append(key, 0.5, 'repairer', 'repaired')).resolves.toBe(2);
    expect(errors).toMatchObject([{ code: 'LIVE_STATE_TOO_LARGE' }]);
    await expect(live.grouping.checkpoint(key)).resolves.toEqual(expect.any(String));
    expect(
      (await history(key.artifactId)).map(({ contributor_ids }) => JSON.parse(contributor_ids)),
    ).toEqual([['legacy-writer', 'repairer']]);
  });

  it('holds only the artifact with a failed startup orphan seal until its retry', async () => {
    const installationId = 'startup-recovery-installation';
    const key = await initialize('failed-startup-orphan', 'doc', installationId);
    const other = await initialize('healthy-startup-artifact', 'doc', installationId);
    const prior = lifecycle();
    await prior.append(key, 0, 'before-restart', 'orphan');
    prior.grouping.close();
    let fail = true;
    const errors: unknown[] = [];
    const live = lifecycle({
      onError: (error) => errors.push(error),
      async beforeSnapshot() {
        if (fail) throw new Error('Storage unavailable during startup.');
      },
    });
    await expect(live.grouping.sweepOrphans(installationId)).resolves.toEqual([]);
    expect(errors).toHaveLength(1);
    await expect(live.append(key, 0, 'after-restart', 'new')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
    });
    await expect(live.append(other, 0, 'writer', 'unaffected')).resolves.toBe(1);
    expect((await repos.readState(key.artifactId))?.state.committedSequence).toBe(1);
    fail = false;
    await live.advance(1);
    await expect(live.append(key, 1, 'after-restart', 'new')).resolves.toBe(2);
    await live.grouping.checkpoint(key);
    expect(
      (await history(key.artifactId)).map(({ contributor_ids }) => JSON.parse(contributor_ids)),
    ).toEqual([['before-restart'], ['after-restart']]);
    await live.grouping.checkpoint(other);
  });

  it('counts unpopulated slot declarations toward the snapshot file budget', async () => {
    const { artifactId } = await initialize('slot-declaration-limit');
    await sql`
      insert into shelf_live_slots (artifact_id, slot_name, schema, mode, row_cap, retain_versions)
      select ${artifactId}, 'slot-' || n, '{}'::jsonb, 'replace', 100, 10 from generate_series(1, 996) n
    `.execute(database);
    const slot = { artifactId, slotName: 'last', mode: 'replace', schema: {} } as const;
    await expect(repos.declareSlot(slot)).resolves.toMatchObject({ slotName: 'last' });
    await expect(repos.declareSlot(slot)).resolves.toMatchObject({ slotName: 'last' });
    await expect(repos.declareSlot({ ...slot, slotName: 'overflow' })).rejects.toMatchObject({
      code: 'LIVE_STATE_TOO_LARGE',
    });
    expect(await repos.getSlot({ artifactId, slotName: 'overflow' })).toBeUndefined();
  });

  it('extends existing live deadlines when migrating', async () => {
    const artifacts = await database
      .selectFrom('shelf_artifacts')
      .select(['artifact_id', 'auto_trash_at'])
      .where('artifact_id', 'in', ['legacy-live-deadline', 'preexisting'])
      .orderBy('artifact_id')
      .execute();
    expect(artifacts).toEqual([
      { artifact_id: 'legacy-live-deadline', auto_trash_at: new Date('2026-10-01T00:00:00Z') },
      { artifact_id: 'preexisting', auto_trash_at: new Date('2026-09-01T00:00:00Z') },
    ]);
  });

  describe('automatic live retention', () => {
    it('gives live creation, edits, slot pushes and share activity both 30-day windows', async () => {
      const installationId = 'live-retention-installation';
      await sql`
        insert into shelf_actors (actor_id, installation_id, actor_kind, actor_name, created_at)
        values ('retention-owner', ${installationId}, 'service', 'Retention owner', transaction_timestamp())
      `.execute(database);
      await sql`
        insert into shelf_workspaces (installation_id, workspace_id, created_by_actor_id, created_at)
        values (${installationId}, 'retention-workspace', 'retention-owner', transaction_timestamp())
      `.execute(database);
      const live = lifecycle();
      const artifacts = createPostgresLiveArtifacts(database, createPostgresLiveInitialSeal(live));
      const revisions = new PostgresRevisionRepository(database);
      const shares = new PostgresShareRepository(database);
      const artifact = await artifacts.create(
        {
          workspaceId: 'retention-workspace',
          liveType: 'doc',
          title: 'Retention',
          description: 'Test',
        },
        { installationId, actorId: 'retention-owner' },
      );
      const { artifactId } = artifact;
      const day = 86_400_000;
      const retention = () =>
        database
          .selectFrom('shelf_artifacts')
          .select(['created_at', 'updated_at', 'auto_trash_at'])
          .where('artifact_id', '=', artifactId)
          .executeTakeFirstOrThrow();
      async function expectDeadline(from: Date) {
        expect((await retention()).auto_trash_at).toEqual(new Date(from.getTime() + 60 * day));
      }
      await expectDeadline((await retention()).created_at);
      await live.append({ artifactId, epoch: 1 }, 0, 'retention-owner', 'edited');
      await expectDeadline((await retention()).updated_at);
      const slot = { artifactId, slotName: 'data', mode: 'replace', schema: {} } as const;
      await repos.declareSlot(slot);
      const { version } = await repos.pushSlotVersion({
        ...slot,
        actorId: 'retention-owner',
        idempotencyKey: 'push',
        requestHash: 'hash',
        rowCount: 0,
        payload: { inlineRows: [] },
      });
      await expectDeadline(version.createdAt);

      const shareCreatedAt = new Date(version.createdAt.getTime() + day);
      const expired = new Date(shareCreatedAt.getTime() + 7 * day);
      const shareId = 'shr_Retention1234567890123';
      await shares.commitCreate({
        namespace: {
          installationId,
          workspaceId: 'retention-workspace',
          actorId: 'retention-owner',
          operation: 'share.create',
          key: 'live-retention',
        },
        fingerprint: `share-create-request/v1:sha256:${'a'.repeat(64)}`,
        purpose: 'user-created',
        result: {
          apiVersion: 'v1',
          installationId,
          workspaceId: 'retention-workspace',
          shareId,
          artifactId,
          visibility: 'unlisted',
          accessType: 'public',
          publicCode: 'RetainCode12',
          target: { mode: 'latest' },
          createdByActorId: 'retention-owner',
          createdAt: shareCreatedAt.toISOString(),
          expiresAt: expired.toISOString(),
          maxSessions: null,
          sessionsUsed: 0,
          revokedAt: null,
          revokedByActorId: null,
        },
      });
      await expectDeadline(expired);
      const revoked = new Date(shareCreatedAt.getTime() + 3 * day);
      await shares.revokeShare({
        installationId,
        workspaceId: 'retention-workspace',
        shareId,
        revokedByActorId: 'retention-owner',
        revokedAt: revoked.toISOString(),
      });
      await expectDeadline(revoked);
      // The global sweep skips locked rows. Protect the other cases' fixtures during this check.
      await database.transaction().execute(async (locks) => {
        await locks
          .selectFrom('shelf_artifacts')
          .select('artifact_id')
          .where('artifact_id', '!=', artifactId)
          .forUpdate()
          .execute();
        for (const since of [30 * day, 60 * day - 1]) {
          await expect(
            revisions.trashDueArtifacts(new Date(revoked.getTime() + since), 100),
          ).resolves.toBe(0);
          await expect(revisions.findTrashedArtifact(artifactId)).resolves.toBeUndefined();
        }
        await expect(
          revisions.trashDueArtifacts(new Date(revoked.getTime() + 60 * day), 100, {
            seal: live.grouping.sealBeforeTrash,
            onError(error) {
              throw error;
            },
          }),
        ).resolves.toBe(1);
        await expect(revisions.findTrashedArtifact(artifactId)).resolves.toMatchObject({
          reason: 'retention',
        });
        expect(await history(artifactId)).toHaveLength(2);
      });
    });
  });

  it('cleans up sealed objects when a later Trash seal rolls back the savepoint', async () => {
    const installationId = 'trash-seal-installation';
    const key = await initialize('trash-seal-rollback', 'doc', installationId);
    const actorId = 'trash-seal-owner';
    await sql`
      insert into shelf_actors (actor_id, installation_id, actor_kind, actor_name, created_at)
      values (${actorId}, ${installationId}, 'service', 'Trash owner', now())
    `.execute(database);
    let remaining = Number.POSITIVE_INFINITY;
    const live = lifecycle({
      async beforeSnapshot() {
        if (--remaining === 0) throw new Error('Second group failed.');
      },
    });
    await live.append(key, 0, actorId, 'original');
    await live.grouping.checkpoint(key);
    const priorContents = [...live.stored.keys()];
    await live.append(key, 1, actorId, 'first pending group');
    const first = await repos.getOpenGroup(key.artifactId);
    if (first === undefined) throw new Error('Missing pending group.');
    await repos.transaction(key.artifactId, (tx) => live.sealer.freeze(tx, first));
    await live.append(key, 2, actorId, 'second pending group');
    remaining = 2;
    const errors: unknown[] = [];
    const revisions = new PostgresRevisionRepository(database);
    await expect(
      revisions.deleteArtifact({
        ...key,
        workspaceId: 'workspace',
        installationId,
        actorId,
        deletedAt: '2026-11-30T00:00:00.000Z',
        recoverableUntil: '2026-12-30T00:00:00.000Z',
        reason: 'manual',
        liveSeal: { seal: live.grouping.sealBeforeTrash, onError: (error) => errors.push(error) },
      }),
    ).resolves.toMatchObject({ status: 'deleted' });
    expect(errors).toEqual([new Error('Second group failed.')]);
    expect(await history(key.artifactId)).toHaveLength(1);
    expect(await repos.listOpenGroups(installationId, { includeTrashed: true })).toEqual(
      expect.arrayContaining([expect.objectContaining({ groupId: first.groupId, sealedAt: null })]),
    );
    expect([...live.stored.keys()]).toEqual(priorContents);
  });

  it('seals at the maximum window, and skips a checkpoint with unchanged canonical content', async () => {
    const key = await initialize('max-window');
    const live = lifecycle({ maxWindowMs: 180_000 });
    for (const seconds of [0, 60, 120]) await live.append(key, seconds, 'owner', 'edit');
    await live.advance(179);
    expect(await history(key.artifactId)).toHaveLength(0);
    await live.advance(180);
    expect(await history(key.artifactId)).toHaveLength(1);
    await live.append(key, 181, 'owner', 'edit');
    await expect(live.grouping.checkpoint(key)).resolves.toBeNull();
    expect(await history(key.artifactId)).toHaveLength(1);
    await live.append(key, 182, 'owner', 'new');
    await expect(live.grouping.checkpoint(key)).resolves.toEqual(expect.any(String));
    expect(await history(key.artifactId)).toHaveLength(2);
  });

  it('creates the initial revision in the creation transaction and seals orphaned groups offline', async () => {
    const key = await initialize('offline-seal');
    const live = lifecycle();
    const initialSeal = createPostgresLiveInitialSeal(live);
    const input = {
      artifactId: key.artifactId,
      workspaceId: 'workspace',
      liveType: 'doc' as const,
      actorId: 'owner',
      title: 'Example',
      description: 'Example doc',
    };
    await expect(
      database.transaction().execute(async (transaction) => {
        await initialSeal(transaction).sealInitial(input);
        throw new Error('roll back creation');
      }),
    ).rejects.toThrow('roll back creation');
    expect(await history(key.artifactId)).toHaveLength(0);
    await database
      .transaction()
      .execute((transaction) => initialSeal(transaction).sealInitial(input));
    await live.append(key, 1, 'owner', 'orphan edit');
    live.grouping.close();
    const empty = await initialize('empty-orphan');
    await repos.openGroup({ ...empty, groupId: 'empty-group', openedAt: live.now() });
    const result = await sealAllLiveGroups({
      ...live,
      installationId: 'installation',
      offlineConfirmation: 'installation',
      repositories: repos,
    });
    expect(result.revisionIds).toHaveLength(1);
    expect(await history(key.artifactId)).toHaveLength(2);
    expect(await repos.listOpenGroups('installation')).toEqual([]);
  });

  it('compares canonical live snapshots and resolves a pinned share through folder reads', async () => {
    const key = await initialize('folder-compatible-live');
    const slot = { artifactId: key.artifactId, slotName: 'rows' };
    const options = { slots: [{ slotName: 'rows', version: 1 }], exportText: 'constant' };
    const live = lifecycle(options);
    await repos.declareSlot({ ...slot, schema: { type: 'object' }, mode: 'replace' });
    const push = (version: number) =>
      repos.pushSlotVersion({
        ...slot,
        actorId: 'feeder',
        idempotencyKey: String(version),
        requestHash: String(version),
        rowCount: 1,
        payload: { inlineRows: [{ value: 42 }] },
      });
    await push(1);
    await live.append(key, 1, 'owner', 'state one');
    const base = await live.grouping.checkpoint(key);
    await live.append(key, 2, 'owner', 'state two');
    await expect(live.grouping.checkpoint(key)).resolves.toBeNull();
    await push(2);
    await live.append(key, 3, 'owner', 'state one');
    const slotOnly = await live.grouping.checkpoint(key);
    if (base === null || slotOnly === null) throw new Error('Missing revisions');
    const targetRevision = base;

    const revisions = new PostgresRevisionRepository(database);
    const shares = new PostgresShareRepository(database);
    const context = { installationId: 'installation', actorId: 'owner', limit: 20 };
    const authorizer = { async authorize() {} };
    const compare = createRevisionComparisonService({ authorizer, revisions });
    await expect(
      compare({ ...context, baseRevisionId: targetRevision, targetRevisionId: slotOnly }),
    ).resolves.toMatchObject({ summary: { changed: 1 }, items: [{ path: 'slots.json' }] });
    const getTree = createFolderTreeService({ authorizer, folders: revisions });
    const tree = await getTree({ ...context, revisionId: targetRevision });
    expect(tree.items.map(({ path }) => path)).toEqual([
      'content.json',
      'slots',
      'slots.json',
      'slots/rows.json',
      'state.bin',
    ]);
    const pinned = await repos.readLiveSnapshot(key.artifactId, targetRevision);
    expect(pinned?.manifest.contentHash).toEqual(tree.contentHash);
    expect(pinned?.contentHash).toEqual(tree.contentHash);
    const rawManifest = live.stored.get(pinned?.manifest.contentId ?? '')?.toString();
    expect(JSON.parse(rawManifest ?? '')).toMatchObject({
      version: 'shelf-folder-manifest/v1',
      entries: tree.items.map(({ path, kind }) => ({ path, kind })),
    });
    const readFile = createFolderEntryContentService({
      authorizer,
      folders: revisions,
      contentReader: live.contentReader,
    });
    const data = await readFile({
      ...context,
      revisionId: targetRevision,
      path: 'slots/rows.json',
    });
    const downloaded: Uint8Array[] = [];
    for await (const bytes of await data.read()) downloaded.push(bytes);
    expect(Buffer.concat(downloaded).toString()).toBe('[{"value":42}]');

    await sql`
      insert into shelf_actors (actor_id, installation_id, actor_kind, actor_name, created_at)
      values ('owner', 'installation', 'service', 'Share owner', transaction_timestamp())
    `.execute(database);
    const share: StoredShare = {
      apiVersion: 'v1',
      installationId: 'installation',
      workspaceId: 'workspace',
      shareId: 'shr_FolderLive123456789012',
      artifactId: key.artifactId,
      visibility: 'unlisted',
      accessType: 'public',
      publicCode: 'LiveSnapshot',
      target: { mode: 'pinned', revisionId: targetRevision },
      createdByActorId: 'owner',
      createdAt: '2026-11-29T00:00:00.000Z',
      expiresAt: null,
      maxSessions: null,
      sessionsUsed: 0,
      revokedAt: null,
      revokedByActorId: null,
    };
    await shares.commitCreate({
      namespace: {
        ...context,
        workspaceId: 'workspace',
        operation: 'share.create',
        key: 'pinned-live',
      },
      fingerprint: `share-create-request/v1:sha256:${'a'.repeat(64)}`,
      result: share,
      purpose: 'user-created',
    });
    const authority = { type: 'public' as const, publicCode: 'LiveSnapshot' };
    await expect(createShareResolutionService({ shares })({ authority })).resolves.toMatchObject({
      revision: { kind: 'folder', revisionId: targetRevision },
      action: { type: 'tree' },
    });
    const access = createShareAccessService({
      shares,
      revisions,
      folders: revisions,
      contentReader: live.contentReader,
    });
    await expect(access.readTree({ authority, limit: 20 })).resolves.toMatchObject({
      items: tree.items.filter(({ path }) => path !== 'state.bin'),
    });
    await expect(access.readTreeFile({ authority, path: 'state.bin' })).rejects.toMatchObject({
      code: 'SHARE_NOT_FOUND',
    });
  });

  it('restores the source revision at a new epoch before emitting the reconnect event', async () => {
    const key = await initialize('restore-service');
    const live = lifecycle();
    await live.append(key, 0, 'human', 'restore me');
    const revisionId = await live.grouping.checkpoint(key);
    if (revisionId === null) throw new Error('Missing revision');
    await live.append(key, 2, 'human', 'later edit');
    const events: number[] = [];
    const restore = createLiveRestoreService({
      ...live,
      repositories: repos,
      onEpochChanged(event) {
        events.push(event.epoch);
      },
    });
    const request = { ...key, revisionId, actorId: 'human', idempotencyKey: 'restore-key' };
    await expect(restore.restore(request)).resolves.toMatchObject({ epoch: 2, replayed: false });
    await expect(restore.restore(request)).resolves.toMatchObject({ epoch: 2, replayed: true });
    const otherSource = (await history(key.artifactId))[1]?.revision_id ?? '';
    expect(otherSource).not.toBe(revisionId);
    await expect(
      restore.restore({ ...request, epoch: 2, revisionId: otherSource }),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(events).toEqual([2]);
    await expect(
      repos.append({ ...key, actorId: 'human', update: Buffer.from('stale') }),
    ).rejects.toMatchObject({ code: 'LIVE_EDIT_CONFLICT' });
    expect((await repos.readState(key.artifactId))?.state.state.toString()).toBe('restore me');
    expect(await history(key.artifactId)).toMatchObject([
      { source_revision_id: null },
      { source_revision_id: null },
      { source_revision_id: revisionId },
    ]);
  });

  it('bounds restore under repeated committed edits and preserves each edit', async () => {
    const key = await initialize('restore-under-edits');
    let editCount = 0;
    let editing = false;
    const live = lifecycle({
      async beforeSnapshot() {
        if (editing && editCount < 4) {
          editCount += 1;
          const edit = { ...key, actorId: 'editor', at: live.now() };
          const sequence = await repos.transaction(key.artifactId, async (tx) => {
            const committed = await tx.append({
              ...edit,
              update: Buffer.from(`concurrent ${editCount}`),
            });
            await live.grouping.recordUpdate(tx, { ...edit, sequence: committed });
            return committed;
          });
          await live.grouping.onCommittedUpdate({ ...edit, sequence });
        }
      },
    });
    await live.append(key, 0, 'owner', 'source');
    const revisionId = await live.grouping.checkpoint(key);
    if (revisionId === null) throw new Error('Missing source revision.');
    await live.append(key, 1, 'editor', 'before restore');
    const events: number[] = [];
    const restore = createLiveRestoreService({
      ...live,
      repositories: repos,
      onEpochChanged: ({ epoch }) => events.push(epoch),
    });
    const request = { ...key, revisionId, actorId: 'owner', idempotencyKey: 'bounded' };
    editing = true;
    await expect(restore.restore(request)).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
      retryable: true,
    });
    expect(editCount).toBe(3);
    expect(events).toEqual([]);
    expect((await repos.readState(key.artifactId))?.state).toMatchObject({
      epoch: 1,
      committedSequence: 5,
    });
    editing = false;
    await expect(restore.restore(request)).resolves.toMatchObject({ epoch: 2, replayed: false });
    expect(events).toEqual([2]);
    const revisions = await history(key.artifactId);
    expect(revisions).toHaveLength(6);
    expect(revisions.at(-1)?.source_revision_id).toBe(revisionId);
  });

  it('rolls back an aborted restore at the epoch commit boundary', async () => {
    const key = await initialize('restore-abort');
    const live = lifecycle();
    await live.append(key, 0, 'owner', 'source');
    const revisionId = await live.grouping.checkpoint(key);
    if (revisionId === null) throw new Error('Missing source revision.');
    const controller = new AbortController();
    const restore = createLiveRestoreService({
      ...live,
      repositories: {
        ...repos,
        transaction: (artifactId, work) =>
          repos.transaction(artifactId, (tx) =>
            work({
              ...tx,
              async recordRestore(...args) {
                await tx.recordRestore(...args);
                controller.abort();
              },
            }),
          ),
      },
      onEpochChanged: () => expect.unreachable('Cancelled restore emitted a reconnect event.'),
    });
    await expect(
      restore.restore({
        ...key,
        revisionId,
        actorId: 'owner',
        idempotencyKey: 'aborted',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_CANCELLED', retryable: true });
    expect(await repos.getSettings(key.artifactId)).toMatchObject({ epoch: 1 });
    expect(await history(key.artifactId)).toHaveLength(1);
    expect(
      await repos.findRestore({ ...key, actorId: 'owner', idempotencyKey: 'aborted' }),
    ).toBeUndefined();
  });

  it('pins the freeze-time payload and prunes exactly the expired versions during and after sealing', async () => {
    const key = await initialize('pin-slots');
    const slot = { artifactId: key.artifactId, slotName: 'rows' };
    const assetPath = 'assets/image.png';
    const frozen = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const options = {
      slots: [{ slotName: 'rows', version: 2 }],
      assets: [assetPath],
      async beforeSnapshot() {
        frozen.resolve(undefined);
        await finish.promise;
      },
    };
    const live = lifecycle(options);
    const asset = {
      contentId: 'pinned-asset',
      contentHash: `sha256:${'1'.repeat(64)}`,
      byteCount: 10,
    };
    const unusedAsset = { ...asset, contentId: 'unused-asset' };
    await repos.registerLiveAsset({
      ...key,
      path: assetPath,
      mediaType: 'image/png',
      content: asset,
    });
    await repos.registerLiveAsset({
      ...key,
      path: 'assets/unused.png',
      mediaType: 'image/png',
      content: unusedAsset,
    });
    await repos.declareSlot({
      ...slot,
      schema: { type: 'object' },
      mode: 'replace',
      retainVersions: 1,
    });
    const data = Buffer.from('[{"value":41}]');
    const external = {
      contentId: 'original-slot',
      byteCount: data.byteLength,
      contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
    };
    live.stored.set(external.contentId, data);
    const push = (value: number) =>
      repos.pushSlotVersion({
        ...slot,
        actorId: 'feeder',
        idempotencyKey: `data-${value}`,
        requestHash: `hash-${value}`,
        rowCount: 1,
        payload: value === 2 ? external : { inlineRows: [{ value }] },
      });
    await push(1);
    await push(2);
    const inventory = new PostgresReferencedContentInventory(database);
    expect(await inventory.listReferencedContent('installation')).toContainEqual({
      ...external,
      revisionCount: 1,
    });
    await live.append(key, 1, 'owner', 'dashboard');
    const sealing = live.grouping.checkpoint(key);
    try {
      await frozen.promise;
      options.slots = [];
      await live.append(key, 2, 'owner', 'chart removed');
      await push(3);
      await push(4);
      expect(await repos.readSlotVersion({ ...slot, version: 2 })).toBeDefined();
      expect(await repos.readSlotVersion({ ...slot, version: 3 })).toBeUndefined();
    } finally {
      finish.resolve(undefined);
      await sealing;
    }
    const revisionId = (await history(key.artifactId))[0]?.revision_id;
    if (revisionId === undefined) throw new Error('Missing pinned revision');
    const pinned = await repos.readLiveSnapshot(key.artifactId, revisionId);
    const payloadEntry = pinned?.entries.find(({ path }) => path === 'slots/rows.json');
    const payload = payloadEntry?.kind === 'file' ? payloadEntry.content : undefined;
    expect(payload?.contentId).not.toBe(external.contentId);
    expect(await repos.readSlotVersion({ ...slot, version: 2 })).toBeUndefined();
    await expect(push(2)).rejects.toMatchObject({ code: 'LIVE_EDIT_CONFLICT' });
    live.stored.delete(external.contentId);
    expect(live.stored.get(payload?.contentId ?? '')?.toString()).toBe('[{"value":41}]');
    expect(await inventory.listReferencedContent('installation')).toEqual(
      expect.arrayContaining([
        { ...unusedAsset, revisionCount: 1 },
        { ...asset, revisionCount: 2 },
        { ...pinned?.manifest, revisionCount: 1 },
        { ...payload, revisionCount: 1 },
      ]),
    );
    expect(
      (await inventory.listReferencedContent('installation')).map(({ contentId }) => contentId),
    ).not.toContain(external.contentId);
    expect(await repos.getOpenGroup(key.artifactId)).toMatchObject({ throughSequence: 2 });
  });

  it('upgrades 0018 and preserves existing artifacts', async () => {
    const result = await sql<{ kind: string }>`
      select kind from shelf_artifacts where artifact_id = 'preexisting'
    `.execute(database);
    expect(result.rows).toEqual([{ kind: 'file' }]);
    await expect(repos.getSettings('preexisting')).resolves.toBeUndefined();
    await insertArtifact('sheet');
    await expect(
      repos.initialize({
        artifactId: 'sheet',
        liveType: 'sheet',
        editMode: 'open',
        engineVersion: '1',
        state: Buffer.alloc(0),
      }),
    ).resolves.toMatchObject({ liveType: 'sheet', epoch: 1 });
  });

  it('serializes appends, replays in sequence and retains the uncompacted tail', async () => {
    const key = await initialize('journal');
    const results = await Promise.all([
      repos.append({ ...key, actorId: 'human', update: Buffer.from('one') }),
      repos.append({ ...key, actorId: 'agent', update: Buffer.from('two') }),
    ]);
    expect(results.toSorted()).toEqual([1, 2]);
    const loaded = await repos.readState(key.artifactId);
    expect(loaded?.state).toMatchObject({
      state: Buffer.from('initial'),
      committedSequence: 2,
      compactedThroughSequence: 0,
    });
    expect(loaded?.tail.map(({ sequence }) => sequence)).toEqual([1, 2]);
    const inputs = ['human', 'agent'];
    for (const [index, sequence] of results.entries()) {
      expect(loaded?.tail[sequence - 1]?.actorId).toBe(inputs[index]);
    }

    const compact = { ...key, throughSequence: 1, state: Buffer.from('compacted') };
    await expect(
      repos.transaction(key.artifactId, async (transaction) => {
        await transaction.compact(compact);
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    await expect(repos.readState(key.artifactId)).resolves.toEqual(loaded);

    await repos.compact(compact);
    const after = await repos.readState(key.artifactId);
    expect(after?.state).toMatchObject({
      state: Buffer.from('compacted'),
      committedSequence: 2,
      compactedThroughSequence: 1,
    });
    expect(after?.tail).toEqual(loaded?.tail.slice(1));
    const journal = await sql<{ sequence: string }>`
      select sequence from shelf_live_updates where artifact_id = ${key.artifactId}
    `.execute(database);
    expect(journal.rows).toEqual([{ sequence: '2' }]);
    await expect(repos.compact({ ...compact, throughSequence: 3 })).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
    });
    await expect(repos.readState(key.artifactId)).resolves.toEqual(after);
  });

  it('changes epochs atomically and rejects stale writers', async () => {
    const key = await initialize('restore');
    const update = { ...key, actorId: 'human', update: Buffer.from('old') };
    await repos.append(update);
    await expect(repos.bumpEpoch({ ...key, state: Buffer.from('restored') })).resolves.toBe(2);
    await expect(repos.append(update)).rejects.toMatchObject({ code: 'LIVE_EDIT_CONFLICT' });
    await expect(repos.readState(key.artifactId)).resolves.toMatchObject({
      state: { epoch: 2, state: Buffer.from('restored'), committedSequence: 0 },
      tail: [],
    });
    await expect(repos.append({ ...update, epoch: 2 })).resolves.toBe(1);
  });

  it('commits journal, group, step, and paced progress together', async () => {
    const key = await initialize('group');
    const openedAt = new Date('2026-11-29T00:00:00Z');
    const lastEditAt = new Date('2026-11-29T00:00:01Z');
    const group = { ...key, groupId: 'group-1', openedAt };
    const operation = {
      ...key,
      actorId: 'human',
      idempotencyKey: 'edit-1',
      requestHash: 'same-request',
    };
    const update = { ...key, actorId: 'human', update: Buffer.from('edit') };

    async function writeEdit(transaction: typeof repos) {
      const prior = await transaction.beginOperation(operation);
      await transaction.openGroup(group);
      await transaction.append(update);
      await transaction.extendGroup({ ...group, lastEditAt });
      await transaction.recordStep({
        ...group,
        stepId: 'step-1',
        actorId: 'human',
        startedAt: openedAt,
        endedAt: lastEditAt,
      });
      await transaction.recordProgress({ ...prior, committedProgress: 1, status: 'complete' });
    }

    await expect(
      repos.transaction(key.artifactId, async (transaction) => {
        await writeEdit(transaction);
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    await expect(repos.getOpenGroup(key.artifactId)).resolves.toBeUndefined();
    await expect(repos.listSteps(group.groupId)).resolves.toEqual([]);
    await expect(repos.readState(key.artifactId)).resolves.toMatchObject({ tail: [] });
    await expect(repos.beginOperation(operation)).resolves.toMatchObject({ committedProgress: 0 });

    await repos.transaction(key.artifactId, writeEdit);
    await expect(repos.beginOperation(operation)).resolves.toMatchObject({
      committedProgress: 1,
      status: 'complete',
    });
    await expect(
      repos.beginOperation({ ...operation, requestHash: 'changed' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(repos.getOpenGroup(key.artifactId)).resolves.toMatchObject({
      groupId: group.groupId,
      lastEditAt,
    });
    await expect(repos.listSteps(group.groupId)).resolves.toMatchObject([
      { actorId: 'human', startedAt: openedAt, endedAt: lastEditAt },
    ]);
    await expect(
      repos.sealGroup({ ...group, sealedAt: lastEditAt, revisionId: null }),
    ).resolves.toMatchObject({ sealedAt: lastEditAt });
    await expect(repos.getOpenGroup(key.artifactId)).resolves.toBeUndefined();
    await expect(repos.extendGroup({ ...group, lastEditAt })).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
    });
    const nextEpoch = await repos.bumpEpoch({ ...key, state: Buffer.from('restored') });
    await expect(repos.beginOperation({ ...operation, epoch: nextEpoch })).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
      committedProgress: 1,
    });
  });

  it('commits board snapshots only on the expected sequence', async () => {
    const key = await initialize('board', 'board');
    const snapshot = { ...key, state: Buffer.from('board'), expectedSequence: 0 };
    await expect(repos.commitSnapshot(snapshot)).resolves.toBe(1);
    await expect(repos.commitSnapshot(snapshot)).rejects.toMatchObject({
      code: 'LIVE_EDIT_CONFLICT',
    });
    await expect(repos.readState(key.artifactId)).resolves.toMatchObject({
      state: { state: Buffer.from('board'), committedSequence: 1, compactedThroughSequence: 1 },
      tail: [],
    });
  });

  it('bounds frozen board snapshots and resumes when the oldest seal completes', async () => {
    const key = await initialize('frozen-board-limit', 'board');
    const live = lifecycle({
      async beforeSnapshot() {
        throw new Error('Seal storage unavailable.');
      },
      onError() {},
    });
    for (let index = 0; index <= 16; index++) {
      await live.append(key, index * 15, `actor-${index}`, `state-${index}`, true);
    }

    await expect(live.append(key, 255, 'next', 'next', true)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
    });
    expect((await repos.readState(key.artifactId))?.state.committedSequence).toBe(17);
    const oldest = await repos.getFrozenGroup(key.artifactId);
    if (oldest === undefined) throw new Error('Expected a frozen group.');
    expect(Buffer.from((await repos.readFrozenBoardState(oldest)) ?? []).toString()).toBe(
      'state-0',
    );

    await repos.sealGroup({ ...oldest, sealedAt: live.now(), revisionId: null });
    await expect(live.append(key, 255, 'next', 'next', true)).resolves.toBe(18);
  });

  it('rejects invalid slot pushes and preserves versions when a declaration is updated', async () => {
    const { artifactId } = await initialize('invalid-slots');
    const slot = { artifactId, slotName: 'metrics' };
    const input = {
      ...slot,
      actorId: 'feeder',
      idempotencyKey: 'valid-key',
      requestHash: 'valid-request',
      payload: { inlineRows: [{ value: 1 }] },
      rowCount: 1,
    };
    await expect(repos.pushSlotVersion(input)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await repos.declareSlot({ ...slot, mode: 'replace', schema: {}, rowCap: 1 });
    await expect(
      repos.pushSlotVersion({
        ...input,
        rowCount: 2,
        payload: { inlineRows: [{}, {}] },
      }),
    ).rejects.toThrow('outside the slot limit');
    await expect(
      repos.pushSlotVersion({
        ...input,
        payload: { inlineRows: [{ value: 'x'.repeat(256 * 1024) }] },
      }),
    ).rejects.toThrow('exceeds 256 KiB');
    await expect(
      repos.pushSlotVersion({
        ...input,
        rowCount: 0,
      }),
    ).rejects.toThrow('invalid row count');
    await expect(repos.pushSlotVersion(input)).resolves.toMatchObject({
      version: { version: 1 },
    });
    const declaration = {
      ...slot,
      mode: 'append' as const,
      schema: { type: 'object' },
      rowCap: 2,
      retainVersions: 3,
      staleAfter: null,
    };
    await expect(repos.declareSlot(declaration)).resolves.toEqual(declaration);
    await expect(repos.getSlot(slot)).resolves.toEqual(declaration);
    await expect(repos.readSlotVersion(slot)).resolves.toMatchObject({ version: 1 });
  });

  it('rejects oversized working state and journal updates without changing the sequence', async () => {
    const key = await initialize('oversized-state');
    await expect(
      repos.compact({
        ...key,
        throughSequence: 0,
        state: Buffer.alloc(10 * 1024 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ code: 'LIVE_STATE_TOO_LARGE' });
    await expect(
      repos.append({
        ...key,
        actorId: 'owner',
        update: Buffer.alloc(1024 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ code: 'LIVE_STATE_TOO_LARGE' });
    await expect(repos.readState(key.artifactId)).resolves.toMatchObject({
      state: { committedSequence: 0, state: Buffer.from('initial') },
      tail: [],
    });
  });

  it('hides working state in Trash outside the offline sealing transaction', async () => {
    const { artifactId } = await initialize('trashed-state');
    await sql`
      insert into shelf_actors (actor_id, installation_id, actor_kind, actor_name, created_at)
      values ('trashed-owner', 'installation', 'service', 'Trash owner', now());
    `.execute(database);
    await sql`
      update shelf_artifacts set deleted_at = now(), recoverable_until = now() + interval '720 hours',
        deleted_by_actor_id = 'trashed-owner', deleted_share_count = 0,
        deletion_reason = 'manual', auto_trash_at = null
      where artifact_id = ${artifactId}
    `.execute(database);
    await expect(repos.readState(artifactId)).resolves.toBeUndefined();
    await expect(
      repos.transaction(artifactId, (transaction) => transaction.readState(artifactId), {
        offlineSeal: true,
      }),
    ).resolves.toMatchObject({ state: { artifactId } });
  });

  it('archives stale edit outcomes without replaying them and removes obsolete journal rows', async () => {
    const initial = await initialize('history-cleanup');
    const { artifactId } = initial;
    const epoch = await repos.bumpEpoch({ ...initial, state: Buffer.from('restored') });
    await sql`insert into shelf_live_updates (artifact_id, epoch, sequence, actor_id, "update")
      values (${artifactId}, 1, 1, 'owner', decode('ab', 'hex'))`.execute(database);
    await repos.append({ artifactId, epoch, actorId: 'owner', update: Buffer.from('current') });
    const operation = {
      artifactId,
      epoch,
      actorId: 'owner',
      idempotencyKey: 'done',
      requestHash: 'hash',
    };
    const pending = { ...operation, idempotencyKey: 'in-flight' };
    await repos.beginOperation({ ...operation, preparePlan: async () => ['target'] });
    await repos.beginOperation(pending);
    const complete = {
      ...operation,
      committedProgress: 2,
      committedSequence: 1,
      status: 'complete' as const,
    };
    await repos.recordProgress(complete);
    await sql`update shelf_live_edit_operations set updated_at = now() - interval '31 days'
      where artifact_id = ${artifactId}`.execute(database);

    await cleanupLiveHistory(database, new Date(), 100);
    const operations = await sql`select idempotency_key from shelf_live_edit_operations
      where artifact_id = ${artifactId}`.execute(database);
    expect(operations.rows).toEqual([{ idempotency_key: 'in-flight' }]);
    await expect(repos.beginOperation(operation)).resolves.toMatchObject({
      ...complete,
      plan: ['target'],
    });
    await expect(repos.recordProgress(complete)).resolves.toMatchObject(complete);
    await expect(
      repos.beginOperation({ ...operation, requestHash: 'different' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const journal = await sql`select epoch from shelf_live_updates
      where artifact_id = ${artifactId}`.execute(database);
    expect(journal.rows).toEqual([{ epoch }]);
  });

  it('replays concurrent slot pushes, scopes keys, and lists external slot content in inventory', async () => {
    const { artifactId } = await initialize('slots');
    const slot = { artifactId, slotName: 'metrics' };
    await expect(
      repos.declareSlot({ ...slot, mode: 'replace', schema: { type: 'object' } }),
    ).resolves.toMatchObject({ rowCap: 10_000, retainVersions: 50 });
    const input = {
      ...slot,
      actorId: 'feeder',
      idempotencyKey: 'same-key',
      requestHash: 'value-1',
      payload: { inlineRows: [{ value: 1 }] },
      rowCount: 1,
    };
    const results = await Promise.all([repos.pushSlotVersion(input), repos.pushSlotVersion(input)]);
    expect(results.filter(({ replayed }) => replayed)).toHaveLength(1);
    expect(results.map(({ version }) => version.version)).toEqual([1, 1]);
    await expect(
      repos.pushSlotVersion({
        ...input,
        requestHash: 'value-2',
        payload: { inlineRows: [{ value: 2 }] },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const descriptor = {
      contentId: 'slot-object',
      contentHash: `sha256:${'a'.repeat(64)}`,
      byteCount: 300_000,
    };
    await expect(
      repos.pushSlotVersion({ ...input, actorId: 'other-feeder', payload: descriptor }),
    ).resolves.toMatchObject({ version: { version: 2 }, replayed: false });
    await expect(repos.readSlotVersion(slot)).resolves.toMatchObject({
      version: 2,
      payload: descriptor,
    });
    await expect(repos.readSlotVersion({ ...slot, version: 1 })).resolves.toMatchObject({
      payload: input.payload,
    });
    const inventory = new PostgresReferencedContentInventory(database);
    await expect(inventory.listReferencedContent('installation')).resolves.toContainEqual({
      ...descriptor,
      revisionCount: 1,
    });
    await expect(inventory.listReferencedContent('other-installation')).resolves.toEqual([]);
    await expect(repos.getOpenGroup(artifactId)).resolves.toBeUndefined();
  });
});
