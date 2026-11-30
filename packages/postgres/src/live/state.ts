import {
  type LiveArtifactHeader,
  type LiveSettings,
  type LiveSettingsRepository,
  type LiveState,
  type LiveStateRepository,
  ShelfCoreError,
} from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import {
  activeArtifactPredicate,
  inTransaction,
  liveConflict,
  lockArtifact,
  requireRow,
  touchArtifact,
  writeLive,
} from './transaction.js';

// A stalled sealer can retain at most 16 additional 10 MiB board snapshots per artifact.
const MAX_FROZEN_BOARD_SNAPSHOTS = 16;

const settingsColumns = sql`
  artifact_id as "artifactId", live_type as "liveType", edit_mode as "editMode",
  engine_version as "engineVersion", epoch
`;

function stateBytes(state: Uint8Array): Buffer {
  if (state.byteLength > 10 * 1024 * 1024) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The live state exceeds 10 MiB.', {
      retryable: false,
    });
  }
  return Buffer.from(state);
}

export function liveSettings(database: ShelfPostgresDatabase): LiveSettingsRepository {
  return {
    initialize(input) {
      const { artifactId, liveType, editMode, engineVersion, state } = input;
      return inTransaction(database, async (transaction) => {
        await lockArtifact(transaction, artifactId);
        const result = await sql<LiveSettings>`
          insert into shelf_live_artifacts (artifact_id, live_type, edit_mode, engine_version)
          values (${artifactId}, ${liveType}, ${editMode}, ${engineVersion})
          returning ${settingsColumns}
        `.execute(transaction);
        const settings = requireRow(result.rows[0]);
        await sql`
          insert into shelf_live_state (artifact_id, epoch, state)
          values (${artifactId}, ${settings.epoch}, ${stateBytes(state)})
        `.execute(transaction);
        return settings;
      });
    },
    async getSettings(artifactId) {
      const result = await sql<LiveSettings>`
        select ${settingsColumns} from shelf_live_artifacts where artifact_id = ${artifactId}
      `.execute(database);
      return result.rows[0];
    },
    async getArtifactHeader(artifactId) {
      const {
        rows: [header],
      } = await sql<LiveArtifactHeader>`
        select coalesce(revision.publisher_metadata ->> 'title', artifact.name) as title,
          artifact.latest_revision_id as "latestSealedRevisionId"
        from shelf_artifacts as artifact
        left join shelf_revisions as revision on revision.revision_id = artifact.latest_revision_id
        where artifact.artifact_id = ${artifactId} and artifact.kind = 'live'
          and artifact.deleted_at is null
      `.execute(database);
      return header;
    },
    setEditMode(input) {
      return writeLive(database, input, async (transaction) => {
        const result = await sql<LiveSettings>`
          update shelf_live_artifacts set edit_mode = ${input.editMode}
          where artifact_id = ${input.artifactId} returning ${settingsColumns}
        `.execute(transaction);
        return requireRow(result.rows[0]);
      });
    },
  };
}

type StateRow = Omit<LiveState, 'committedSequence' | 'compactedThroughSequence'> & {
  committedSequence: string;
  compactedThroughSequence: string;
};

export function liveState(
  database: ShelfPostgresDatabase,
  snapshotRead = false,
): LiveStateRepository {
  return {
    async append(input) {
      const { artifactId, epoch, actorId, update } = input;
      if (update.byteLength > 1024 * 1024) {
        throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The live update exceeds 1 MiB.', {
          retryable: false,
        });
      }
      return writeLive(database, input, async (transaction) => {
        const result = await sql<{ sequence: string }>`
          with advanced as (
            update shelf_live_state
            set committed_sequence = committed_sequence + 1, updated_at = transaction_timestamp()
            where artifact_id = ${artifactId}
            returning committed_sequence
          )
          insert into shelf_live_updates (artifact_id, epoch, sequence, actor_id, "update")
          select ${artifactId}, ${epoch}, committed_sequence, ${actorId}, ${Buffer.from(update)}
          from advanced returning sequence
        `.execute(transaction);
        await touchArtifact(transaction, artifactId);
        return Number(requireRow(result.rows[0]).sequence);
      });
    },
    readState(artifactId, throughSequence) {
      return inTransaction(database, async (transaction) => {
        // A repeatable-read transaction already sees state and journal from the same snapshot.
        const locked = await sql`
          select artifact_id from shelf_artifacts where artifact_id = ${artifactId} ${activeArtifactPredicate(transaction, artifactId)}
          ${snapshotRead ? sql`` : sql`for share`}
        `.execute(transaction);
        if (locked.rows.length === 0) return undefined;
        const {
          rows: [row],
        } = await sql<StateRow>`
          select artifact_id as "artifactId", epoch, state, committed_sequence as "committedSequence",
            compacted_through_sequence as "compactedThroughSequence", updated_at as "updatedAt"
          from shelf_live_state where artifact_id = ${artifactId}
        `.execute(transaction);
        if (row === undefined) return undefined;
        const result = await sql<{
          sequence: string;
          actorId: string;
          update: Buffer;
          createdAt: Date;
        }>`
          select sequence, actor_id as "actorId", "update", created_at as "createdAt"
          from shelf_live_updates where artifact_id = ${artifactId} and epoch = ${row.epoch}
            and sequence > ${row.compactedThroughSequence}
            ${throughSequence === undefined ? sql`` : sql`and sequence <= ${throughSequence}`}
          order by sequence
        `.execute(transaction);
        return {
          state: {
            ...row,
            committedSequence: Number(row.committedSequence),
            compactedThroughSequence: Number(row.compactedThroughSequence),
          },
          tail: result.rows.map((entry) => ({
            ...entry,
            artifactId,
            epoch: row.epoch,
            sequence: Number(entry.sequence),
          })),
        };
      });
    },
    compact(input) {
      const { artifactId, epoch, throughSequence, state } = input;
      return writeLive(database, input, async (transaction) => {
        const result = await sql`
          update shelf_live_state set state = ${stateBytes(state)},
            compacted_through_sequence = ${throughSequence}, updated_at = transaction_timestamp()
          where artifact_id = ${artifactId}
            and compacted_through_sequence <= ${throughSequence}
            and committed_sequence >= ${throughSequence}
          returning artifact_id
        `.execute(transaction);
        if (result.rows.length === 0)
          throw liveConflict('The compaction watermark is outside the committed range.');
        await sql`
          delete from shelf_live_updates where artifact_id = ${artifactId} and epoch = ${epoch}
            and sequence <= ${throughSequence}
        `.execute(transaction);
      });
    },
    commitSnapshot(input) {
      const { artifactId, epoch, expectedSequence, state } = input;
      return writeLive(database, input, async (transaction) => {
        // Preserve the old board bytes only when an edit would overwrite a frozen boundary.
        const frozen = await sql`
          update shelf_live_groups g set frozen_board_state = s.state
          from shelf_live_state s where s.artifact_id = ${artifactId} and s.epoch = ${epoch}
            and s.committed_sequence = ${expectedSequence} and g.artifact_id = s.artifact_id
            and g.epoch = s.epoch and g.through_sequence = s.committed_sequence
            and g.frozen and g.sealed_at is null and g.frozen_board_state is null
          returning g.group_id
        `.execute(transaction);
        if (frozen.rows.length > 0) {
          const backlog = await sql<{ count: number }>`
            select count(*)::integer as count from shelf_live_groups
            where artifact_id = ${artifactId} and sealed_at is null and frozen
              and frozen_board_state is not null
          `.execute(transaction);
          if ((backlog.rows[0]?.count ?? 0) > MAX_FROZEN_BOARD_SNAPSHOTS) {
            throw new ShelfCoreError(
              'SERVICE_UNAVAILABLE',
              'The board has too many snapshots waiting to seal. Retry after sealing resumes.',
              { retryable: true },
            );
          }
        }
        const {
          rows: [row],
        } = await sql<{ sequence: string }>`
          update shelf_live_state set state = ${stateBytes(state)}, updated_at = transaction_timestamp(),
            committed_sequence = committed_sequence + 1,
            compacted_through_sequence = committed_sequence + 1
          where artifact_id = ${artifactId} and committed_sequence = ${expectedSequence}
            and committed_sequence = compacted_through_sequence
          returning committed_sequence as sequence
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The snapshot base sequence changed.');
        await touchArtifact(transaction, artifactId);
        return Number(row.sequence);
      });
    },
    bumpEpoch(input) {
      const { artifactId, epoch, state } = input;
      return writeLive(database, input, async (transaction) => {
        const openGroup = await sql`
          select group_id from shelf_live_groups where artifact_id = ${artifactId} and sealed_at is null
        `.execute(transaction);
        if (openGroup.rows.length > 0)
          throw liveConflict('Seal the open group before changing epochs.');
        const {
          rows: [row],
        } = await sql<{ epoch: number }>`
          update shelf_live_artifacts set epoch = epoch + 1 where artifact_id = ${artifactId}
          returning epoch
        `.execute(transaction);
        const nextEpoch = requireRow(row).epoch;
        await sql`
          update shelf_live_state set epoch = ${nextEpoch}, state = ${stateBytes(state)},
            committed_sequence = 0, compacted_through_sequence = 0, updated_at = transaction_timestamp()
          where artifact_id = ${artifactId}
        `.execute(transaction);
        await sql`
          delete from shelf_live_updates where artifact_id = ${artifactId} and epoch = ${epoch}
        `.execute(transaction);
        return nextEpoch;
      });
    },
  };
}
