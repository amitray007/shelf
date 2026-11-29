import type {
  LiveEditOperation,
  LiveEditOperationKey,
  LiveEditOperationRepository,
} from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { checkRequestHash, liveConflict, requireRow, writeLive } from './transaction.js';

const columns = sql`
  artifact_id as "artifactId", epoch, actor_id as "actorId", idempotency_key as "idempotencyKey",
  request_hash as "requestHash", committed_progress as "committedProgress", status
`;

async function findOperation(
  database: ShelfPostgresDatabase,
  { artifactId, actorId, idempotencyKey }: LiveEditOperationKey,
) {
  const {
    rows: [row],
  } = await sql<LiveEditOperation>`
    select ${columns} from shelf_live_edit_operations
    where artifact_id = ${artifactId} and actor_id = ${actorId} and idempotency_key = ${idempotencyKey}
    union all
    select ${columns} from shelf_live_edit_operation_archive
    where artifact_id = ${artifactId} and actor_id = ${actorId} and idempotency_key = ${idempotencyKey}
  `.execute(database);
  return row;
}

export function liveOperations(database: ShelfPostgresDatabase): LiveEditOperationRepository {
  return {
    beginOperation(input) {
      const { artifactId, epoch, actorId, idempotencyKey, requestHash } = input;
      return writeLive(database, input, async (transaction) => {
        const existing = await findOperation(transaction, input);
        if (existing !== undefined) {
          checkRequestHash(existing.requestHash, requestHash);
          if (existing.epoch !== epoch) {
            throw liveConflict(
              'The edit operation belongs to a previous epoch.',
              existing.committedProgress,
            );
          }
          return existing;
        }
        const result = await sql<LiveEditOperation>`
          insert into shelf_live_edit_operations (artifact_id, epoch, actor_id, idempotency_key, request_hash)
          values (${artifactId}, ${epoch}, ${actorId}, ${idempotencyKey}, ${requestHash})
          returning ${columns}
        `.execute(transaction);
        return requireRow(result.rows[0]);
      });
    },
    recordProgress(input) {
      const { artifactId, epoch, actorId, idempotencyKey, requestHash, committedProgress, status } =
        input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<LiveEditOperation>`
          update shelf_live_edit_operations set committed_progress = ${committedProgress},
            status = ${status}, updated_at = transaction_timestamp()
          where artifact_id = ${artifactId} and epoch = ${epoch} and actor_id = ${actorId}
            and idempotency_key = ${idempotencyKey} and request_hash = ${requestHash}
            and (status = 'pending' and committed_progress <= ${committedProgress}
              or status = ${status} and committed_progress = ${committedProgress})
          returning ${columns}
        `.execute(transaction);
        if (row !== undefined) return row;
        const existing = await findOperation(transaction, input);
        if (
          existing?.epoch === epoch &&
          existing.requestHash === requestHash &&
          existing.status === status &&
          existing.committedProgress === committedProgress
        )
          return existing;
        throw liveConflict('The edit operation progress changed.');
      });
    },
  };
}
