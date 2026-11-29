import type { LiveGroup, LiveGroupRepository, LiveStep } from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveConflict, writeLive } from './transaction.js';

const groupColumns = sql`
  artifact_id as "artifactId", epoch, group_id as "groupId", opened_at as "openedAt",
  last_edit_at as "lastEditAt", sealed_at as "sealedAt", sealed_revision_id as "sealedRevisionId"
`;
const stepColumns = sql`
  step_id as "stepId", group_id as "groupId", actor_id as "actorId",
  started_at as "startedAt", ended_at as "endedAt"
`;

export function liveGroups(database: ShelfPostgresDatabase): LiveGroupRepository {
  return {
    openGroup(input) {
      const { artifactId, epoch, groupId, openedAt } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<LiveGroup>`
          insert into shelf_live_groups (artifact_id, epoch, group_id, opened_at, last_edit_at)
          values (${artifactId}, ${epoch}, ${groupId}, ${openedAt}, ${openedAt})
          on conflict (artifact_id) where sealed_at is null do nothing
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live artifact already has an open group.');
        return row;
      });
    },
    async getOpenGroup(artifactId) {
      const result = await sql<LiveGroup>`
        select ${groupColumns} from shelf_live_groups
        where artifact_id = ${artifactId} and sealed_at is null
      `.execute(database);
      return result.rows[0];
    },
    extendGroup(input) {
      const { artifactId, epoch, groupId, lastEditAt } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<LiveGroup>`
          update shelf_live_groups set last_edit_at = greatest(last_edit_at, ${lastEditAt})
          where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
            and sealed_at is null
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group is no longer open.');
        return row;
      });
    },
    sealGroup(input) {
      const { artifactId, epoch, groupId, sealedAt, revisionId } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<LiveGroup>`
          update shelf_live_groups set sealed_at = ${sealedAt}, sealed_revision_id = ${revisionId}
          where artifact_id = ${artifactId} and epoch = ${epoch} and group_id = ${groupId}
            and sealed_at is null and last_edit_at <= ${sealedAt}
            and (${revisionId}::text is null or exists (
              select 1 from shelf_revisions where revision_id = ${revisionId} and artifact_id = ${artifactId}
            ))
          returning ${groupColumns}
        `.execute(transaction);
        if (row === undefined) throw liveConflict('The live group could not be sealed.');
        return row;
      });
    },
    recordStep(input) {
      const { artifactId, epoch, groupId, stepId, actorId, startedAt, endedAt } = input;
      return writeLive(database, input, async (transaction) => {
        const {
          rows: [row],
        } = await sql<LiveStep>`
          insert into shelf_live_steps (step_id, group_id, actor_id, started_at, ended_at)
          select ${stepId}, group_id, ${actorId}, ${startedAt}, ${endedAt}
          from shelf_live_groups
          where group_id = ${groupId} and artifact_id = ${artifactId} and epoch = ${epoch}
            and sealed_at is null and opened_at <= ${startedAt}
          on conflict (step_id) do update set ended_at = greatest(shelf_live_steps.ended_at, excluded.ended_at)
          where shelf_live_steps.group_id = excluded.group_id
            and shelf_live_steps.actor_id = excluded.actor_id
            and shelf_live_steps.started_at = excluded.started_at
          returning ${stepColumns}
        `.execute(transaction);
        if (row === undefined)
          throw liveConflict('The step could not be recorded in the open group.');
        return row;
      });
    },
    async listSteps(groupId) {
      const result = await sql<LiveStep>`
        select ${stepColumns} from shelf_live_steps where group_id = ${groupId}
        order by started_at, step_id
      `.execute(database);
      return result.rows;
    },
  };
}
