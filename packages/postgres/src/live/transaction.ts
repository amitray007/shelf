import { type LiveEpoch, ShelfCoreError } from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { autoTrashDeadline } from '../retention-deadline.js';

export function liveConflict(message: string, committedProgress?: number): ShelfCoreError {
  return new ShelfCoreError('LIVE_EDIT_CONFLICT', message, {
    retryable: false,
    ...(committedProgress === undefined ? {} : { committedProgress }),
  });
}

export function checkRequestHash(actual: string, expected: string): void {
  if (actual !== expected) {
    throw new ShelfCoreError(
      'IDEMPOTENCY_CONFLICT',
      'The key already identifies a different request.',
      {
        retryable: false,
      },
    );
  }
}

export function inTransaction<Result>(
  database: ShelfPostgresDatabase,
  work: (transaction: ShelfPostgresDatabase) => Promise<Result>,
): Promise<Result> {
  return database.isTransaction ? work(database) : database.transaction().execute(work);
}

// The offline operator may seal one trashed artifact under its transaction's normal row lock.
const offlineSeals = new WeakMap<ShelfPostgresDatabase, string>();

export async function withOfflineSeal<Result>(
  transaction: ShelfPostgresDatabase,
  artifactId: string,
  work: () => Promise<Result>,
): Promise<Result> {
  offlineSeals.set(transaction, artifactId);
  try {
    return await work();
  } finally {
    offlineSeals.delete(transaction);
  }
}

export function activeArtifactPredicate(database: ShelfPostgresDatabase, artifactId: string) {
  return offlineSeals.get(database) === artifactId ? sql`` : sql`and deleted_at is null`;
}

export async function lockArtifact(
  database: ShelfPostgresDatabase,
  artifactId: string,
): Promise<void> {
  const result = await sql`
    select artifact_id from shelf_artifacts
    where artifact_id = ${artifactId} and kind = 'live'
      ${activeArtifactPredicate(database, artifactId)}
    for update
  `.execute(database);
  if (result.rows.length === 0) {
    throw new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The live artifact was not found.', {
      retryable: false,
    });
  }
}

export async function lockLive(
  database: ShelfPostgresDatabase,
  artifactId: string,
  expectedEpoch?: number,
): Promise<void> {
  await lockArtifact(database, artifactId);
  const {
    rows: [settings],
  } = await sql<{ epoch: number }>`
    select epoch from shelf_live_artifacts where artifact_id = ${artifactId}
  `.execute(database);
  if (settings === undefined) {
    throw new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The live artifact settings were not found.', {
      retryable: false,
    });
  }
  if (expectedEpoch !== undefined && settings.epoch !== expectedEpoch) {
    throw liveConflict('The live artifact epoch changed.');
  }
}

export function writeLive<Result>(
  database: ShelfPostgresDatabase,
  input: LiveEpoch,
  work: (transaction: ShelfPostgresDatabase) => Promise<Result>,
): Promise<Result> {
  return inTransaction(database, async (transaction) => {
    await lockLive(transaction, input.artifactId, input.epoch);
    return work(transaction);
  });
}

export async function touchArtifact(
  database: ShelfPostgresDatabase,
  artifactId: string,
  activityAt?: Date,
): Promise<void> {
  const now =
    activityAt === undefined
      ? sql<Date>`transaction_timestamp()`
      : sql<Date>`${activityAt}::timestamptz`;
  await sql`
    update shelf_artifacts set
      updated_at = greatest(updated_at, ${now}),
      auto_trash_at = case when retention_mode = 'keep' then null
        else (
          select case when deadline is null then null else greatest(deadline, auto_trash_at) end
          from (select ${autoTrashDeadline(now)} as deadline) as calculated
        )
      end
    where artifact_id = ${artifactId}
  `.execute(database);
}

export function requireRow<Row>(row: Row | undefined): Row {
  if (row === undefined) throw new Error('The live mutation returned no row.');
  return row;
}
