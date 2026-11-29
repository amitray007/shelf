import { randomBytes } from 'node:crypto';

import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  createPostgresMigrator,
  migratePostgresToLatest,
  PostgresReferencedContentInventory,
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
    await expect(migratePostgresToLatest(database)).resolves.toEqual([
      { migrationName: '0019_live_artifacts', status: 'Success' },
    ]);
  });

  afterAll(async () => {
    await database.destroy();
    try {
      if (created) await admin.query(`drop database ${databaseName} with (force)`);
    } finally {
      await admin.end();
    }
  });

  async function insertArtifact(artifactId: string, kind: 'live' | 'file' = 'live') {
    await sql`
      insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id)
      values (${artifactId}, ${kind}, 'Example', 'workspace', 'installation')
    `.execute(database);
  }

  async function initialize(artifactId: string, liveType: 'doc' | 'board' = 'doc') {
    await insertArtifact(artifactId);
    await repos.initialize({
      artifactId,
      liveType,
      editMode: 'open',
      engineVersion: 'fixture-1',
      state: Buffer.from('initial'),
    });
    return { artifactId, epoch: 1 };
  }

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
    ).rejects.toMatchObject({ code: 'LIVE_TYPE_UNAVAILABLE' });
    await expect(repos.getSettings('sheet')).resolves.toBeUndefined();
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
