import {
  LIVE_SNAPSHOT_MEDIA_TYPE,
  type LiveSnapshotRepository,
  type LiveRestoreRecords,
  normalizePortableFolderPath,
  type SealedContent,
  ShelfCoreError,
} from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { liveGroups } from './groups.js';
import {
  checkRequestHash,
  inTransaction,
  liveConflict,
  lockLive,
  touchArtifact,
  writeLive,
} from './transaction.js';

interface ObjectRow {
  content_id: string;
  content_hash: string;
  byte_count: string;
}

function descriptor(row: ObjectRow): SealedContent {
  return {
    contentId: row.content_id,
    contentHash: row.content_hash,
    byteCount: Number(row.byte_count),
  };
}

export function liveSnapshots(
  database: ShelfPostgresDatabase,
): LiveSnapshotRepository & LiveRestoreRecords {
  return {
    async findRestore({ artifactId, actorId, idempotencyKey, sourceRevisionId }) {
      const {
        rows: [row],
      } = await sql<{ source_revision_id: string; revision_id: string; epoch: number }>`
        select source_revision_id, revision_id, epoch from shelf_live_restores
        where artifact_id = ${artifactId} and actor_id = ${actorId} and idempotency_key = ${idempotencyKey}
      `.execute(database);
      if (row === undefined) return undefined;
      checkRequestHash(row.source_revision_id, sourceRevisionId);
      return {
        artifactId,
        revisionId: row.revision_id,
        epoch: row.epoch,
        previousEpoch: row.epoch - 1,
      };
    },
    async recordRestore({ artifactId, actorId, idempotencyKey, sourceRevisionId }, result) {
      await sql`
        insert into shelf_live_restores (artifact_id, actor_id, idempotency_key, source_revision_id, revision_id, epoch)
        values (${artifactId}, ${actorId}, ${idempotencyKey}, ${sourceRevisionId}, ${result.revisionId}, ${result.epoch})
      `.execute(database);
    },
    async latestSnapshotHash(artifactId) {
      const {
        rows: [row],
      } = await sql<{ hash: string | null }>`
        select revision.content_hash as hash
        from shelf_artifacts as artifact
        join shelf_revisions as revision on revision.revision_id = artifact.latest_revision_id
        where artifact.artifact_id = ${artifactId} and revision.kind = 'live'
      `.execute(database);
      return row?.hash ?? undefined;
    },
    async readLiveSnapshot(artifactId, revisionId, options) {
      const {
        rows: [revision],
      } = await sql<
        ObjectRow & { contributors: string[]; group_id: string | null; installation_id: string }
      >`
        select content_id, content_hash, byte_count, installation_id,
          array(select jsonb_array_elements_text((publisher_metadata ->> 'liveContributors')::jsonb)) as contributors,
          (select group_id from shelf_live_groups where sealed_revision_id = revision_id) as group_id
        from shelf_revisions
        where revision_id = ${revisionId} and artifact_id = ${artifactId} and kind = 'live'
      `.execute(database);
      if (revision === undefined) return undefined;
      const { rows } = await sql<
        | { path: string; kind: 'directory' }
        | (ObjectRow & { path: string; kind: 'file'; media_type: string })
      >`
        select path, kind, media_type, content_id, content_hash, byte_count from shelf_revision_entries
        where revision_id = ${revisionId} order by path
      `.execute(database);
      const steps =
        revision.group_id === null ? [] : await liveGroups(database).listSteps(revision.group_id);
      const actorIds = [
        ...new Set([...revision.contributors, ...steps.map(({ actorId }) => actorId)]),
      ];
      const actors =
        options?.includeActors === true && actorIds.length > 0
          ? (
              await sql<{ actorId: string; displayName: string; kind: 'human' | 'agent' }>`
            select actor.actor_id as "actorId",
              coalesce(nullif(person.name, ''), actor.actor_name) as "displayName",
              case when actor.actor_kind = 'service' then 'agent' else 'human' end as kind
            from shelf_actors as actor
            left join auth."user" as person on person.id = actor.auth_user_id
              and actor.actor_kind = 'human'
            where actor.installation_id = ${revision.installation_id}
              and actor.actor_id = any(${actorIds}::text[])
          `.execute(database)
            ).rows
          : undefined;
      return {
        artifactId,
        revisionId,
        manifest: descriptor(revision),
        contentHash: revision.content_hash,
        contributors: revision.contributors,
        steps,
        ...(actors === undefined ? {} : { actors }),
        entries: rows.map((row) =>
          row.kind === 'directory'
            ? { path: row.path, kind: row.kind }
            : {
                path: row.path,
                kind: row.kind,
                mediaType: row.media_type,
                content: descriptor(row),
              },
        ),
      };
    },
    insertLiveSnapshot(input) {
      return inTransaction(database, async (transaction) => {
        const {
          artifactId,
          revisionId,
          manifest,
          entries,
          sourceRevisionId,
          actorId,
          workspaceId,
          title,
          description,
          contributors,
        } = input;
        await lockLive(transaction, artifactId);
        const artifact = await transaction
          .selectFrom('shelf_artifacts')
          .select(['installation_id', 'workspace_id', 'name', 'latest_revision_id'])
          .where('artifact_id', '=', artifactId)
          .executeTakeFirstOrThrow();
        if (workspaceId !== undefined && artifact.workspace_id !== workspaceId) {
          throw new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The live artifact was not found.', {
            retryable: false,
          });
        }
        const previous =
          artifact.latest_revision_id === null
            ? undefined
            : await transaction
                .selectFrom('shelf_revisions')
                .select([
                  sql<string | null>`publisher_metadata ->> 'title'`.as('title'),
                  sql<string | null>`publisher_metadata ->> 'description'`.as('description'),
                ])
                .where('revision_id', '=', sourceRevisionId ?? artifact.latest_revision_id)
                .executeTakeFirst();
        const snapshotDescription = description ?? previous?.description;
        const ordinal = await transaction
          .selectFrom('shelf_revisions')
          .select(sql<string>`coalesce(max(revision_number), 0) + 1`.as('next'))
          .where('artifact_id', '=', artifactId)
          .executeTakeFirstOrThrow();
        const files = entries.filter((entry) => entry.kind === 'file');
        const scope = {
          installation_id: artifact.installation_id,
          workspace_id: artifact.workspace_id,
          artifact_id: artifactId,
          revision_id: revisionId,
        };
        await transaction
          .insertInto('shelf_revisions')
          .values({
            ...scope,
            kind: 'live',
            revision_number: ordinal.next,
            content_id: manifest.contentId,
            content_hash: manifest.contentHash,
            byte_count: String(manifest.byteCount),
            total_byte_count: String(
              files.reduce((total, entry) => total + entry.content.byteCount, 0),
            ),
            file_count: files.length,
            original_file_name: 'content.json',
            media_type: LIVE_SNAPSHOT_MEDIA_TYPE,
            provenance_classification:
              sourceRevisionId === undefined ? 'direct-publish' : 'restore',
            operation: sourceRevisionId === undefined ? 'file.publish' : 'revision.restore',
            actor_id: actorId,
            publisher_metadata: {
              title: title ?? previous?.title ?? artifact.name,
              ...(snapshotDescription === undefined || snapshotDescription === null
                ? {}
                : { description: snapshotDescription }),
              liveContributors: JSON.stringify(contributors ?? [actorId]),
            },
            source_revision_id: sourceRevisionId ?? null,
            created_at: sql`transaction_timestamp()`,
          })
          .execute();
        await transaction
          .insertInto('shelf_revision_entries')
          .values(
            entries.map((entry) => ({
              ...scope,
              path: entry.path,
              kind: entry.kind,
              ...(entry.kind === 'file'
                ? {
                    media_type: entry.mediaType,
                    content_id: entry.content.contentId,
                    content_hash: entry.content.contentHash,
                    byte_count: String(entry.content.byteCount),
                  }
                : {
                    media_type: null,
                    content_id: null,
                    content_hash: null,
                    byte_count: null,
                  }),
            })),
          )
          .execute();
        await transaction
          .updateTable('shelf_artifacts')
          .set({ latest_revision_id: revisionId })
          .where('artifact_id', '=', artifactId)
          .execute();
        if (sourceRevisionId !== undefined) await touchArtifact(transaction, artifactId);
      });
    },
    registerLiveAsset(input) {
      const { artifactId, mediaType, content, maxTotalBytes } = input;
      const path = normalizePortableFolderPath(input.path);
      if (!path.startsWith('assets/')) {
        throw new ShelfCoreError('INVALID_REQUEST', 'A live asset path must start with assets/.', {
          retryable: false,
        });
      }
      return writeLive(database, input, async (transaction) => {
        if (maxTotalBytes !== undefined) {
          const {
            rows: [quota],
          } = await sql<{ allowed: boolean }>`
            select coalesce(bool_or(path = ${path}), false)
              or coalesce(sum(byte_count), 0) + ${content.byteCount}::bigint <= ${maxTotalBytes}::bigint
              as allowed
            from shelf_live_assets where artifact_id = ${artifactId}
          `.execute(transaction);
          if (quota?.allowed !== true)
            throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The board asset quota is full.', {
              retryable: false,
            });
        }
        const {
          rows: [row],
        } = await sql<ObjectRow>`
          insert into shelf_live_assets (artifact_id, path, media_type, content_id, content_hash, byte_count)
          values (${artifactId}, ${path}, ${mediaType}, ${content.contentId}, ${content.contentHash}, ${content.byteCount})
          on conflict (artifact_id, path) do update set path = excluded.path
          where shelf_live_assets.media_type = excluded.media_type
            and shelf_live_assets.content_hash = excluded.content_hash
            and shelf_live_assets.byte_count = excluded.byte_count
          returning content_id, content_hash, byte_count
        `.execute(transaction);
        if (row === undefined)
          throw liveConflict('A different board asset already uses this path.');
        return descriptor(row);
      });
    },
    async readLiveAsset(artifactId, path) {
      const {
        rows: [row],
      } = await sql<ObjectRow & { path: string; media_type: string }>`
        select path, media_type, content_id, content_hash, byte_count from shelf_live_assets
        where artifact_id = ${artifactId} and path = ${normalizePortableFolderPath(path)}
      `.execute(database);
      return row === undefined
        ? undefined
        : {
            path: row.path,
            kind: 'file',
            mediaType: row.media_type,
            content: descriptor(row),
          };
    },
  };
}
