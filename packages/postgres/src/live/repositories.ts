import {
  createLiveInitialSeal,
  type LiveInitialSeal,
  type LiveRepositories,
  type LiveSealerDependencies,
  ShelfCoreError,
} from '@shelf/core';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveGroups } from './groups.js';
import { liveOperations } from './operations.js';
import { liveSnapshots } from './snapshots.js';
import { liveSlots } from './slots.js';
import { liveSettings, liveState } from './state.js';
import { inTransaction, lockLive, withOfflineSeal } from './transaction.js';

export function createPostgresLiveRepositories(database: ShelfPostgresDatabase): LiveRepositories {
  return {
    ...liveSettings(database),
    ...liveState(database),
    ...liveOperations(database),
    ...liveGroups(database),
    ...liveSlots(database),
    ...liveSnapshots(database),
    async withSlotRead(select, consume) {
      for (let attempt = 0; ; attempt++) {
        let selected = false;
        try {
          return await database
            .transaction()
            .setIsolationLevel('repeatable read')
            .execute(async (transaction) => {
              const repos = {
                ...liveSettings(transaction),
                ...liveState(transaction, true),
                ...liveSlots(transaction, true),
              };
              const selection = await select(repos);
              selected = true;
              return consume(selection);
            });
        } catch (error) {
          if (
            selected ||
            typeof error !== 'object' ||
            error === null ||
            !('code' in error) ||
            error.code !== '40001'
          )
            throw error;
          if (attempt >= 2) {
            throw new ShelfCoreError(
              'CONTENT_UNAVAILABLE',
              'The live slot changed during the read.',
              {
                retryable: true,
                cause: error,
              },
            );
          }
        }
      }
    },
    transaction(artifactId, work, options) {
      return inTransaction(database, (transaction) => {
        const run = async () => {
          await lockLive(transaction, artifactId);
          return work(createPostgresLiveRepositories(transaction));
        };
        return options?.offlineSeal === true
          ? withOfflineSeal(transaction, artifactId, run)
          : run();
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
