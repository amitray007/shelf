import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type CommitFolderPublishInput,
  type CommitPublishInput,
  canonicalFolderManifest,
  createLiveGroupingService,
  type LiveSnapshotSource,
  type StoredPublish,
} from '@shelf/core';
import { initializeSheet, sheetCellId } from '@shelf/core/live/sheets';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
  PostgresRevisionRepository,
} from '@shelf/postgres';
import { LocalContentStorage } from '@shelf/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { storeSlotPayload } from '../src/live/slots.js';
import { runShelfAdmin } from '../src/operator/cli.js';

const adminConnectionString = process.env.SHELF_TEST_POSTGRES_URL;
const suffix = randomBytes(8).toString('hex');
const sourceName = `shelf_backup_source_${suffix}`;
const restoreName = `shelf_backup_restore_${suffix}`;
const sourceUrl = databaseUrl(sourceName);
const restoreUrl = databaseUrl(restoreName);
let root = '';

function databaseUrl(name: string): string {
  if (adminConnectionString === undefined) return 'postgresql:///shelf_test_not_configured';
  const value = new URL(adminConnectionString);
  value.pathname = `/${name}`;
  return value.toString();
}

beforeAll(async () => {
  if (adminConnectionString === undefined) return;
  root = await mkdtemp(join(tmpdir(), 'shelf-backup-integration-'));
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`CREATE DATABASE ${sourceName}`);
  } finally {
    await admin.end();
  }
  const source = createPostgresDatabase({ connectionString: sourceUrl });
  try {
    await migratePostgresToLatest(source);
  } finally {
    await source.destroy();
  }
});

beforeAll(async () => {
  if (adminConnectionString === undefined) return;
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`CREATE DATABASE ${restoreName}`);
  } finally {
    await admin.end();
  }
});

afterAll(async () => {
  if (adminConnectionString === undefined) return;
  await rm(root, { force: true, recursive: true });
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${sourceName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

// The restored database drop waits for a PostgreSQL checkpoint (12 s in the slow run).
afterAll(async () => {
  if (adminConnectionString === undefined) return;
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${restoreName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}, 30_000);

const describePostgres = adminConnectionString === undefined ? describe.skip : describe;

describePostgres('offline Local File backup and restore', () => {
  it('recovers PostgreSQL metadata and byte-exact immutable content into empty targets', async () => {
    const sourceContentRoot = join(root, 'source-content');
    const restoredContentRoot = join(root, 'restored-content');
    const backupDirectory = join(root, 'backup-one');
    const sourceDatabase = createPostgresDatabase({ connectionString: sourceUrl });
    const sourceRepository = new PostgresRevisionRepository(sourceDatabase);
    const sourceStorage = new LocalContentStorage({ root: sourceContentRoot });
    const staged = await sourceStorage.stage(chunks('recoverable bytes'), {});
    const sealed = await sourceStorage.seal(staged, descriptor('recoverable bytes'));
    const revision = storedRevision(sealed);
    await sourceRepository.commitPublish(publishInput(revision));
    const folderFileStage = await sourceStorage.stage(chunks(''), {});
    const folderFile = await sourceStorage.seal(folderFileStage, descriptor(''));
    const folderEntries = [
      { path: 'empty', kind: 'directory' as const },
      {
        path: 'nested.txt',
        kind: 'file' as const,
        mediaType: 'text/plain',
        content: folderFile,
      },
    ];
    const canonical = canonicalFolderManifest(folderEntries);
    const manifestStage = await sourceStorage.stage(
      (async function* content() {
        yield canonical.bytes;
      })(),
      {},
    );
    const manifest = await sourceStorage.seal(manifestStage, {
      contentHash: canonical.contentHash,
      byteCount: canonical.bytes.byteLength,
    });
    const folderPublish: CommitFolderPublishInput = {
      namespace: {
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-agent',
        operation: 'file.publish',
        key: 'backup-folder',
      },
      fingerprint: `folder-publish-request/v1:sha256:${'b'.repeat(64)}`,
      result: {
        apiVersion: 'v1',
        kind: 'folder',
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        artifactId: 'art_backup_folder_AAAAAAA',
        revisionId: 'rev_backup_folder_AAAAAAA',
        manifest,
        rootName: 'Project',
        totalByteCount: folderFile.byteCount,
        fileCount: 1,
        provenance: {
          classification: 'direct-publish',
          observed: { actorId: 'actor-agent', operation: 'file.publish' },
        },
        publisherMetadata: {},
      },
      entries: folderEntries,
    };
    await sourceRepository.commitFolderPublish(folderPublish);
    const live = createPostgresLiveRepositories(sourceDatabase);
    const key = { artifactId: 'trashed-live', epoch: 1 };
    const liveFixtures = new Pool({ connectionString: sourceUrl });
    await liveFixtures.query(
      `insert into shelf_artifacts (artifact_id, kind, name, workspace_id, installation_id)
       values ($1, 'live', 'Trashed draft', 'workspace-main', 'installation-main')`,
      [key.artifactId],
    );
    await live.initialize({
      ...key,
      liveType: 'doc',
      editMode: 'open',
      engineVersion: 'test',
      state: Buffer.from('initial'),
    });
    const grouping = createLiveGroupingService({
      repositories: live,
      sealer: {
        async seal() {
          throw new Error('Unexpected seal');
        },
      },
      now: () => new Date(),
      schedule: () => () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await live.transaction(key.artifactId, async (transaction) => {
      const update = {
        ...key,
        actorId: 'actor-agent',
        at: new Date(),
        update: Buffer.from('edit'),
      };
      const sequence = await transaction.append(update);
      await grouping.recordUpdate(transaction, { ...update, sequence });
    });
    await liveFixtures.query(
      `insert into shelf_actors (actor_id, installation_id, actor_kind, actor_name, created_at)
       values ('actor-agent', 'installation-main', 'service', 'Backup actor', transaction_timestamp())`,
    );
    await liveFixtures.query(
      `update shelf_artifacts set deleted_at = transaction_timestamp(),
       recoverable_until = transaction_timestamp() + interval '720 hours',
       deleted_by_actor_id = 'actor-agent', deleted_share_count = 0, deletion_reason = 'manual',
       auto_trash_at = null where artifact_id = $1`,
      [key.artifactId],
    );
    await liveFixtures.end();
    await sourceDatabase.destroy();

    const sourceEnvironment = environment(sourceUrl, sourceContentRoot);
    const backupArgs = [
      'backup',
      'create',
      '--output',
      backupDirectory,
      '--confirm-offline',
      'installation-main',
    ];
    const openGroup = await command(sourceEnvironment, backupArgs);
    expect(openGroup.code).toBe(1);
    expect(openGroup.stdout).toBe('');
    expect(JSON.parse(openGroup.stderr)).toMatchObject({ error: { code: 'ADMIN_FAILED' } });
    const sealedLive = await command(
      sourceEnvironment,
      ['live', 'seal-all', '--confirm-offline', 'installation-main'],
      {
        async snapshot({ tail }) {
          expect(tail).toHaveLength(1);
          return {
            state: Buffer.from('sealed edit'),
            content: Buffer.from('{"text":"sealed edit"}'),
            assets: [],
            slots: [],
          };
        },
      },
    );
    expect(sealedLive.code, sealedLive.stderr).toBe(0);
    const [liveRevisionId] = JSON.parse(sealedLive.stdout).revisionIds;
    expect(liveRevisionId).toMatch(/^rev_/u);

    const created = await command(environment(sourceUrl, sourceContentRoot), [
      'backup',
      'create',
      '--output',
      backupDirectory,
      '--confirm-offline',
      'installation-main',
    ]);
    expect(created.code, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      status: 'created',
      backupId: 'backup-one',
      referencedContent: 7,
    });

    const blockedTarget = new Pool({ connectionString: restoreUrl });
    await blockedTarget.query('CREATE TYPE public.restore_blocker AS (value text)');
    const blocked = await command(environment(restoreUrl, restoredContentRoot), [
      'backup',
      'restore',
      '--from',
      backupDirectory,
      '--confirm-offline',
      'installation-main',
    ]);
    await blockedTarget.query('DROP TYPE public.restore_blocker');
    await blockedTarget.end();
    expect(blocked.code).toBe(1);
    expect(blocked.stdout).toBe('');
    expect(JSON.parse(blocked.stderr)).toMatchObject({ error: { code: 'ADMIN_FAILED' } });

    const privilegedTarget = new Pool({ connectionString: restoreUrl });
    await privilegedTarget.query('ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC');
    const privilegeBlocked = await command(environment(restoreUrl, restoredContentRoot), [
      'backup',
      'restore',
      '--from',
      backupDirectory,
      '--confirm-offline',
      'installation-main',
    ]);
    await privilegedTarget.query('ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM PUBLIC');
    await privilegedTarget.end();
    expect(privilegeBlocked.code).toBe(1);
    expect(privilegeBlocked.stdout).toBe('');
    expect(JSON.parse(privilegeBlocked.stderr)).toMatchObject({
      error: { code: 'ADMIN_FAILED' },
    });

    const restored = await command(environment(restoreUrl, restoredContentRoot), [
      'backup',
      'restore',
      '--from',
      backupDirectory,
      '--confirm-offline',
      'installation-main',
    ]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(JSON.parse(restored.stdout)).toMatchObject({
      status: 'restored',
      backupId: 'backup-one',
      referencedContent: 7,
    });

    const restoredDatabase = createPostgresDatabase({ connectionString: restoreUrl });
    const restoredRevision = await new PostgresRevisionRepository(restoredDatabase).findRevision(
      revision.revisionId,
    );
    expect(restoredRevision).toEqual(revision);
    const restoredStorage = new LocalContentStorage({ root: restoredContentRoot });
    await expect(collect(await restoredStorage.read(revision.content, {}))).resolves.toBe(
      'recoverable bytes',
    );
    await expect(collect(await restoredStorage.read(folderFile, {}))).resolves.toBe('');
    await expect(collect(await restoredStorage.read(manifest, {}))).resolves.toBe(
      new TextDecoder().decode(canonical.bytes),
    );
    await expect(
      new PostgresRevisionRepository(restoredDatabase).listFolderEntries({
        installationId: 'installation-main',
        revisionId: folderPublish.result.revisionId,
        limit: 10,
      }),
    ).resolves.toEqual({ items: folderEntries });
    const restoredLive = createPostgresLiveRepositories(restoredDatabase);
    expect(await restoredLive.getOpenGroup(key.artifactId)).toBeUndefined();
    const restoredSnapshot = await restoredLive.readLiveSnapshot(key.artifactId, liveRevisionId);
    const state = restoredSnapshot?.entries.find(({ path }) => path === 'state.bin');
    if (state?.kind !== 'file') throw new Error('Missing restored live state');
    await expect(collect(await restoredStorage.read(state.content, {}))).resolves.toBe(
      'sealed edit',
    );
    await expect(
      restoredLive.transaction(key.artifactId, async () => undefined),
    ).rejects.toMatchObject({
      code: 'ARTIFACT_NOT_FOUND',
    });
    await restoredDatabase.destroy();
  });

  it('backs up one large slot payload shared by 80 sheet bindings with --seal-all', async () => {
    const sourceDatabase = createPostgresDatabase({ connectionString: sourceUrl });
    const live = createPostgresLiveRepositories(sourceDatabase);
    const contentRoot = join(root, 'source-content');
    const storage = new LocalContentStorage({ root: contentRoot });
    const key = { artifactId: 'repeated-sheet-bindings', epoch: 1 };
    const actorId = 'actor-agent';
    const doc = new Y.Doc();
    try {
      await sourceDatabase
        .insertInto('shelf_artifacts')
        .values({
          artifact_id: key.artifactId,
          installation_id: 'installation-main',
          workspace_id: 'workspace-main',
          kind: 'live',
          name: 'Repeated sheet bindings',
        })
        .execute();
      const model = initializeSheet(doc, 80, 1);
      await live.initialize({
        ...key,
        editMode: 'open',
        liveType: 'sheet',
        engineVersion: '1',
        state: Y.encodeStateAsUpdate(doc),
      });
      const before = Y.encodeStateVector(doc);
      const slot = { ...key, slotName: 'orders' };
      await live.declareSlot({ ...slot, mode: 'replace', schema: { type: 'object' } });
      const rows = [{ amount: 'x'.repeat(8 * 1024 * 1024) }];
      const payload = await storeSlotPayload(storage, rows, new AbortController().signal);
      await live.pushSlotVersion({
        ...slot,
        actorId,
        payload,
        rowCount: 1,
        idempotencyKey: 'large-orders',
        requestHash: 'orders',
      });
      const column = model.columns.get(0);
      for (const row of model.rows.toArray()) {
        const id = sheetCellId(row, column);
        model.bindings.set(id, {
          slot: slot.slotName,
          rows: [row],
          columns: [column],
          fields: ['amount'],
        });
      }
      await live.transaction(key.artifactId, async (tx) => {
        const at = new Date();
        const groupId = 'repeated-bindings-group';
        const sequence = await tx.append({
          ...key,
          actorId,
          update: Y.encodeStateAsUpdate(doc, before),
        });
        await tx.openGroup({ ...key, groupId, openedAt: at });
        await tx.recordStep({
          ...key,
          groupId,
          actorId,
          stepId: 'bind-amount',
          startedAt: at,
          endedAt: at,
          firstSequence: sequence,
        });
        await tx.extendGroup({ ...key, groupId, throughSequence: sequence, lastEditAt: at });
      });
      const backup = await command(environment(sourceUrl, contentRoot), [
        'backup',
        'create',
        '--output',
        join(root, 'sheet-backup'),
        '--confirm-offline',
        'installation-main',
        '--seal-all',
      ]);
      expect(backup.code, backup.stderr).toBe(0);
      expect(JSON.parse(backup.stdout)).toMatchObject({
        status: 'created',
        backupId: 'sheet-backup',
      });
      const artifact = await sourceDatabase
        .selectFrom('shelf_artifacts')
        .select('latest_revision_id')
        .where('artifact_id', '=', key.artifactId)
        .executeTakeFirstOrThrow();
      const snapshot = await live.readLiveSnapshot(
        key.artifactId,
        artifact.latest_revision_id ?? '',
      );
      const content = snapshot?.entries.find(({ path }) => path === 'content.json');
      if (content?.kind !== 'file') throw new Error('Missing sealed sheet content.');
      expect(content.content.byteCount).toBeLessThan(32 * 1024);
      const exported = JSON.parse(await collect(await storage.read(content.content, {})));
      expect(exported).toMatchObject({ bindingValues: 'slots', cells: [] });
      expect(exported.bindings).toHaveLength(80);
      if ('inlineRows' in payload) throw new Error('Expected an external slot payload.');
      expect(
        snapshot?.entries.filter(({ kind, path }) => kind === 'file' && path.startsWith('slots/')),
      ).toMatchObject([
        {
          kind: 'file',
          path: 'slots/orders.json',
          mediaType: 'application/json',
          content: { byteCount: payload.byteCount, contentHash: payload.contentHash },
        },
      ]);
    } finally {
      doc.destroy();
      await sourceDatabase.destroy();
    }
  }, 20_000);
});

function environment(databaseUrlValue: string, contentRoot: string) {
  return {
    DATABASE_URL: databaseUrlValue,
    SHELF_STORAGE_DRIVER: 'local',
    SHELF_STORAGE_LOCAL_ROOT: contentRoot,
    SHELF_INSTALLATION_ID: 'installation-main',
  };
}

async function command(
  environmentValue: Record<string, string>,
  args: string[],
  liveSnapshotSource?: LiveSnapshotSource,
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runShelfAdmin(['node', 'shelf-admin', ...args], {
    env: environmentValue,
    ...(liveSnapshotSource === undefined ? {} : { liveSnapshotSource }),
    stdout: (chunk) => stdout.push(chunk),
    stderr: (chunk) => stderr.push(chunk),
    async readStdin() {
      return '';
    },
  });
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

async function* chunks(value: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(value);
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<string> {
  const values: Uint8Array[] = [];
  for await (const chunk of source) values.push(chunk);
  return Buffer.concat(values).toString('utf8');
}

function descriptor(value: string) {
  return {
    contentHash: `sha256:${createHash('sha256').update(value).digest('hex')}`,
    byteCount: Buffer.byteLength(value),
  };
}

function storedRevision(content: StoredPublish['content']): StoredPublish {
  return {
    apiVersion: 'v1',
    installationId: 'installation-main',
    workspaceId: 'workspace-main',
    artifactId: 'art_backup_AAAAAAAAAAAAAAAA',
    revisionId: 'rev_backup_AAAAAAAAAAAAAAAA',
    content,
    originalFileName: 'backup.txt',
    mediaType: 'text/plain',
    provenance: {
      classification: 'direct-publish',
      observed: { actorId: 'actor-agent', operation: 'file.publish' },
    },
    publisherMetadata: { source: 'backup-integration' },
  };
}

function publishInput(result: StoredPublish): CommitPublishInput {
  return {
    namespace: {
      installationId: result.installationId,
      workspaceId: result.workspaceId,
      actorId: result.provenance.observed.actorId,
      operation: 'file.publish',
      key: 'backup-integration',
    },
    fingerprint: `publish-request/v1:sha256:${'a'.repeat(64)}`,
    result,
  };
}
