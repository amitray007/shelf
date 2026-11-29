import type { LiveEditOperation, LiveEditOperationRepository } from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { checkRequestHash, liveConflict, requireRow, writeLive } from './transaction.js';

const columns = sql`
  artifact_id as "artifactId", epoch, actor_id as "actorId", idempotency_key as "idempotencyKey",
  request_hash as "requestHash", committed_progress as "committedProgress", status
`;

export function liveOperations(database: ShelfPostgresDatabase): LiveEditOperationRepository {
  return {
    beginOperation(input) {
      const { artifactId, epoch, actorId, idempotencyKey, requestHash } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [existing],
        } = await sql<LiveEditOperation>`
          select ${columns} from shelf_live_edit_operations
          where artifact_id = ${artifactId} and actor_id = ${actorId}
            and idempotency_key = ${idempotencyKey}
        `.execute(transaction);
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
          update shelf_live_edit_operations set committed_progress = ${committedProgress}, status = ${status}
          where artifact_id = ${artifactId} and epoch = ${epoch} and actor_id = ${actorId}
            and idempotency_key = ${idempotencyKey} and request_hash = ${requestHash}
            and (status = 'pending' and committed_progress <= ${committedProgress}
              or status = ${status} and committed_progress = ${committedProgress})
          returning ${columns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The edit operation progress changed.');
        return row;
      });
    },
  };
}
