import type { LiveRepositories } from '@shelf/core';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveGroups } from './groups.js';
import { liveOperations } from './operations.js';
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
    transaction(artifactId, work) {
      return inTransaction(database, async (transaction) => {
        await lockLive(transaction, artifactId);
        return work(createPostgresLiveRepositories(transaction));
      });
    },
  };
}
