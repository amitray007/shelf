import {
  createLiveInitialSeal,
  type LiveInitialSeal,
  type LiveRepositories,
  type LiveSealerDependencies,
} from '@shelf/core';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveGroups } from './groups.js';
import { liveOperations } from './operations.js';
import { liveSnapshots } from './snapshots.js';
import { liveSlots } from './slots.js';
import { liveSettings, liveState } from './state.js';
import { inTransaction, lockLive } from './transaction.js';

export function createPostgresLiveRepositories(database: ShelfPostgresDatabase): LiveRepositories {
  return {
    ...liveSettings(database),
    ...liveState(database),
    ...liveOperations(database),
    ...liveGroups(database),
    ...liveSlots(database),
    ...liveSnapshots(database),
    transaction(artifactId, work) {
      return inTransaction(database, async (transaction) => {
        await lockLive(transaction, artifactId);
        return work(createPostgresLiveRepositories(transaction));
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
