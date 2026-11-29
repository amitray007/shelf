import {
  createLiveInitialSeal,
  type LiveInitialSeal,
  type LiveRepositories,
  type LiveSealerDependencies,
} from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveGroups } from './groups.js';
import { liveOperations } from './operations.js';
import { liveSnapshots } from './snapshots.js';
import { liveSlots } from './slots.js';
import { liveSettings, liveState } from './state.js';
import { inTransaction, lockLive, withOfflineSeal } from './transaction.js';

async function withSavepoint<Result>(
  transaction: ShelfPostgresDatabase,
  work: () => Promise<Result>,
): Promise<Result> {
  await sql`savepoint shelf_live_write`.execute(transaction);
  try {
    return await work();
  } catch (error) {
    await sql`rollback to savepoint shelf_live_write`.execute(transaction);
    throw error;
  } finally {
    await sql`release savepoint shelf_live_write`.execute(transaction);
  }
}

export function createPostgresLiveRepositories(database: ShelfPostgresDatabase): LiveRepositories {
  return {
    ...liveSettings(database),
    ...liveState(database),
    ...liveOperations(database),
    ...liveGroups(database),
    ...liveSlots(database),
    ...liveSnapshots(database),
    transaction(artifactId, work, options) {
      return inTransaction(database, (transaction) => {
        const run = async () => {
          await lockLive(transaction, artifactId);
          return work(createPostgresLiveRepositories(transaction));
        };
        const seal = () =>
          options?.offlineSeal === true ? withOfflineSeal(transaction, artifactId, run) : run();
        return options?.savepoint === true && database.isTransaction
          ? withSavepoint(transaction, seal)
          : seal();
      });
    },
  };
}

export function createPostgresLiveInitialSeal(
  dependencies: LiveSealerDependencies,
): (database: ShelfPostgresDatabase) => LiveInitialSeal {
  return (database) => {
    if (!database.isTransaction)
      throw new Error('Initial live sealing requires the artifact creation transaction.');
    return createLiveInitialSeal(createPostgresLiveRepositories(database), dependencies);
  };
}
