import type { LiveGroup, LiveGroupRepository, LiveStep } from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { pruneSlotVersions } from './slots.js';
import { activeArtifactPredicate, liveConflict, writeLive } from './transaction.js';

type GroupRow = Omit<LiveGroup, 'throughSequence' | 'frozenSlots'> & {
  throughSequence: number | null;
  frozenSlots: NonNullable<LiveGroup['frozenSlots']> | null;
};
type StepRow = Omit<LiveStep, 'firstSequence'> & { firstSequence: number | null };

const groupColumns = sql`
  artifact_id as "artifactId", epoch, group_id as "groupId", opened_at as "openedAt",
  last_edit_at as "lastEditAt", through_sequence::float8 as "throughSequence",
  sealed_at as "sealedAt", sealed_revision_id as "sealedRevisionId", frozen_slots as "frozenSlots"
`;
function group(row: GroupRow): LiveGroup {
  const { throughSequence, frozenSlots, ...fields } = row;
  return {
    ...fields,
    ...(throughSequence === null ? {} : { throughSequence }),
    ...(frozenSlots === null ? {} : { frozenSlots }),
  };
}

const stepColumns = sql`
  step_id as "stepId", group_id as "groupId", actor_id as "actorId",
  first_sequence::float8 as "firstSequence", started_at as "startedAt", ended_at as "endedAt"
`;

export function liveGroups(database: ShelfPostgresDatabase): LiveGroupRepository {
  return {
    openGroup(input) {
      const { artifactId, epoch, groupId, openedAt } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<GroupRow>`
          insert into shelf_live_groups (artifact_id, epoch, group_id, opened_at, last_edit_at)
          values (${artifactId}, ${epoch}, ${groupId}, ${openedAt}, ${openedAt})
          on conflict (artifact_id) where sealed_at is null and not frozen do nothing
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live artifact already has an open group.');
        return group(row);
      });
    },
    async listOpenGroups(installationId, options) {
      const result = await sql<GroupRow>`
        select ${groupColumns} from shelf_live_groups
        where sealed_at is null and artifact_id in (
          select artifact_id from shelf_artifacts where installation_id = ${installationId}
            ${options?.includeTrashed === true ? sql`` : sql`and deleted_at is null`}
        )
        order by opened_at, artifact_id, through_sequence nulls first
      `.execute(database);
      return result.rows.map(group);
    },
    async lastGroupedSequence({ artifactId, epoch }) {
      const result = await sql<{ sequence: number }>`
        select coalesce(max(through_sequence), 0)::float8 as sequence
        from shelf_live_groups where artifact_id = ${artifactId} and epoch = ${epoch}
          and through_sequence is not null
      `.execute(database);
      return result.rows[0]?.sequence ?? 0;
    },
    async getOpenGroup(artifactId) {
      const result = await sql<GroupRow>`
        select ${groupColumns} from shelf_live_groups
        where artifact_id = ${artifactId} and sealed_at is null and not frozen
          and artifact_id in (
            select artifact_id from shelf_artifacts where artifact_id = ${artifactId}
              ${activeArtifactPredicate(database, artifactId)}
          )
      `.execute(database);
      const row = result.rows[0];
      return row === undefined ? undefined : group(row);
    },
    async getFrozenGroup(artifactId) {
      const result = await sql<GroupRow>`
        select ${groupColumns} from shelf_live_groups
        where artifact_id = ${artifactId} and sealed_at is null and frozen
          and artifact_id in (
            select artifact_id from shelf_artifacts where artifact_id = ${artifactId}
              ${activeArtifactPredicate(database, artifactId)}
          )
        order by through_sequence nulls first, group_id
        limit 1
      `.execute(database);
      const row = result.rows[0];
      return row === undefined ? undefined : group(row);
    },
    freezeGroup(input, slots) {
      const { artifactId, epoch, groupId } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<GroupRow>`
          update shelf_live_groups set frozen = true, frozen_slots = ${JSON.stringify(slots)}::jsonb
          where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
            and sealed_at is null and not frozen
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group boundary changed.');
        return group(row);
      });
    },
    reopenGroupForRepair(input) {
      const { artifactId, epoch, groupId, throughSequence = 0 } = input;
      return writeLive(database, input, async (transaction) => {
        const unsealed = sql`
          from shelf_live_groups
          where artifact_id = ${artifactId} and epoch = ${epoch} and sealed_at is null
        `;
        const later = sql`
          select group_id ${unsealed} and group_id <> ${groupId}
            and (through_sequence > ${throughSequence} or not frozen)
        `;
        const {
          rows: [boundary],
        } = await sql<{
          lastEditAt: Date;
          throughSequence: number;
          hasLater: boolean;
        }>`
          select max(last_edit_at) as "lastEditAt", coalesce(max(through_sequence), 0)::float8 as "throughSequence",
            count(*) > 1 as "hasLater"
          ${unsealed}
            and (group_id = ${groupId} or through_sequence > ${throughSequence} or not frozen)
          having bool_or(group_id = ${groupId} and coalesce(through_sequence, 0) = ${throughSequence})
        `.execute(transaction);
        if (boundary === undefined) return undefined;
        // Invalid boundaries cannot produce revisions. Keep their acknowledged steps and journal.
        if (boundary.hasLater) {
          await sql`update shelf_live_steps set group_id = ${groupId} where group_id in (${later})`.execute(
            transaction,
          );
          await sql`delete from shelf_live_groups where group_id in (${later})`.execute(
            transaction,
          );
        }
        const {
          rows: [row],
        } = await sql<GroupRow>`
          update shelf_live_groups set frozen = false, frozen_board_state = null, frozen_slots = null,
            through_sequence = ${boundary.throughSequence}, last_edit_at = ${boundary.lastEditAt}
          where group_id = ${groupId} returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group boundary changed.');
        return group(row);
      });
    },
    async readFrozenBoardState({ artifactId, epoch, groupId }) {
      const result = await sql<{ state: Buffer | null }>`
        select frozen_board_state as state from shelf_live_groups
        where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
          and sealed_at is null and frozen
      `.execute(database);
      return result.rows[0]?.state ?? undefined;
    },
    extendGroup(input) {
      const { artifactId, epoch, groupId, lastEditAt, throughSequence } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<GroupRow>`
          update shelf_live_groups set last_edit_at = greatest(last_edit_at, ${lastEditAt}),
            through_sequence = greatest(through_sequence, ${throughSequence ?? null}::bigint)
          where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
            and sealed_at is null and not frozen
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group is no longer open.');
        return group(row);
      });
    },
    sealGroup(input) {
      const { artifactId, epoch, groupId, sealedAt, revisionId } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<GroupRow>`
          update shelf_live_groups set sealed_at = ${sealedAt}, sealed_revision_id = ${revisionId},
            frozen_board_state = null, frozen_slots = null
          where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
            and sealed_at is null and last_edit_at <= ${sealedAt}
            and (${revisionId}::text is null or exists (
              select 1 from shelf_revisions where revision_id = ${revisionId} and artifact_id = ${artifactId}
            ))
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group could not be sealed.');
        await pruneSlotVersions(transaction, artifactId);
        return group(row);
      });
    },
    recordStep(input) {
      const { artifactId, epoch, groupId, stepId, actorId, startedAt, endedAt, firstSequence } =
        input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<StepRow>`
          insert into shelf_live_steps (step_id, group_id, actor_id, started_at, ended_at, first_sequence)
          select ${stepId}, group_id, ${actorId}, ${startedAt}, ${endedAt}, ${firstSequence ?? null}
          from shelf_live_groups
          where group_id = ${groupId} and artifact_id = ${artifactId} and epoch = ${epoch}
            and sealed_at is null and not frozen and opened_at <= ${startedAt}
          on conflict (step_id) do update set ended_at = greatest(shelf_live_steps.ended_at, excluded.ended_at)
          where shelf_live_steps.group_id = excluded.group_id
            and shelf_live_steps.actor_id = excluded.actor_id
            and shelf_live_steps.started_at = excluded.started_at
          returning ${stepColumns}
        `.execute(transaction);
        if (row === undefined)
          throw liveConflict('The step could not be recorded in the open group.');
        const { firstSequence: start, ...fields } = row;
        return start === null ? fields : { ...fields, firstSequence: start };
      });
    },
    async listSteps(groupId) {
      const result = await sql<StepRow>`
        select ${stepColumns} from shelf_live_steps where group_id = ${groupId}
        order by first_sequence nulls last, started_at, step_id
      `.execute(database);
      return result.rows.map(({ firstSequence, ...fields }) =>
        firstSequence === null ? fields : { ...fields, firstSequence },
      );
    },
  };
}
