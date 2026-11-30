import {
  createLiveInitialSeal,
  type LiveInitialSeal,
  type LiveRepositories,
  type LiveSealerDependencies,
  ShelfCoreError,
} from '@shelf/core';
import { sql } from 'kysely';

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
    async isMemberAuthorityActive({ kind, id, installationId, actorId }) {
      // The gateway already authenticated the secret and bound it to this identity.
      const authority =
        kind === 'access-credential'
          ? sql`join shelf_access_credentials as authority on authority.actor_id = actor.actor_id
                and authority.installation_id = actor.installation_id
                and authority.credential_id = ${id} and authority.revoked_at is null
                and (authority.expires_at is null or authority.expires_at > clock_timestamp())`
          : sql`join auth."session" as authority on authority."userId" = actor.auth_user_id
                and authority.id = ${id} and authority."expiresAt" > clock_timestamp()`;
      const { rows } = await sql`
        select actor.actor_id from shelf_actors as actor ${authority}
        where actor.actor_id = ${actorId} and actor.installation_id = ${installationId}
          and actor.disabled_at is null
        for share of actor, authority
      `.execute(database);
      return rows.length !== 0;
    },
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
                ...liveGroups(transaction),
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
