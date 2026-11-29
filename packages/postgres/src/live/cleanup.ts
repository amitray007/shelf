import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { pruneSkippedSlotVersions } from './slots.js';

const OPERATION_ARCHIVE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export async function cleanupLiveHistory(
  database: ShelfPostgresDatabase,
  now: Date,
  limit: number,
): Promise<void> {
  const cutoff = new Date(now.getTime() - OPERATION_ARCHIVE_AGE_MS);
  // Keep retry outcomes and key ownership after moving rows out of the working table.
  await sql`
    with due as (
      select op.artifact_id, op.actor_id, op.idempotency_key
      from shelf_live_edit_operations op join shelf_live_artifacts live using (artifact_id)
      where op.updated_at <= ${cutoff}
        and (op.status <> 'pending' or op.epoch < live.epoch)
      order by op.updated_at, op.artifact_id, op.actor_id, op.idempotency_key
      limit ${limit} for key share of live skip locked
    ), archived as (
      delete from shelf_live_edit_operations op using due
      where (op.artifact_id, op.actor_id, op.idempotency_key) =
        (due.artifact_id, due.actor_id, due.idempotency_key)
      returning op.artifact_id, op.epoch, op.actor_id, op.idempotency_key, op.request_hash,
        op.committed_progress, op.status, op.plan, op.committed_sequence
    )
    insert into shelf_live_edit_operation_archive (
      artifact_id, epoch, actor_id, idempotency_key, request_hash, committed_progress, status, plan, committed_sequence
    )
    select * from archived
  `.execute(database);

  await sql`
    with due as (
      select journal.artifact_id, journal.epoch, journal.sequence
      from shelf_live_updates journal join shelf_live_state live using (artifact_id)
      where journal.epoch < live.epoch
      order by journal.artifact_id, journal.epoch, journal.sequence
      limit ${limit} for update of journal skip locked
    )
    delete from shelf_live_updates journal using due
    where (journal.artifact_id, journal.epoch, journal.sequence) =
      (due.artifact_id, due.epoch, due.sequence)
  `.execute(database);
  await pruneSkippedSlotVersions(database, limit);
}
