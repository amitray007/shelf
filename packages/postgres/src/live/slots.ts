import { LIVE_LIMITS } from '@shelf/contracts';
import {
  LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT,
  type LiveSlot,
  type LiveSlotHead,
  type LiveSlotKey,
  type LiveSlotPayload,
  type LiveSlotReference,
  type LiveSlotRepository,
  type LiveSlotSummary,
  type LiveSlotVersionSummary,
  type LiveSlotVersion,
  ShelfCoreError,
} from '@shelf/core';
import { sql, type RawBuilder } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import {
  checkRequestHash,
  inTransaction,
  lockLive,
  liveConflict,
  requireRow,
  touchArtifact,
} from './transaction.js';

const slotColumns = sql`
  artifact_id as "artifactId", slot_name as "slotName", schema, mode,
  row_cap as "rowCap", retain_versions as "retainVersions", stale_after_seconds as "staleAfter"
`;
const versionColumns = sql`
  artifact_id as "artifactId", slot_name as "slotName", version, actor_id as "actorId",
  idempotency_key as "idempotencyKey", request_hash as "requestHash", row_count as "rowCount",
  inline_rows as "inlineRows", content_id as "contentId", content_hash as "contentHash",
  byte_count as "byteCount", created_at as "createdAt"
`;

type VersionRow = Omit<LiveSlotVersion, 'payload' | 'version'> & {
  version: string;
  inlineRows: Extract<LiveSlotPayload, { inlineRows: unknown }>['inlineRows'] | null;
  contentId: string | null;
  contentHash: string | null;
  byteCount: string | null;
};

function slotVersion(row: VersionRow): LiveSlotVersion {
  const { inlineRows, contentId, contentHash, byteCount, version, ...fields } = row;
  if (inlineRows !== null) return { ...fields, version: Number(version), payload: { inlineRows } };
  if (contentId === null || contentHash === null || byteCount === null) {
    throw new Error('Stored slot version has no payload.');
  }
  return {
    ...fields,
    version: Number(version),
    payload: { contentId, contentHash, byteCount: Number(byteCount) },
  };
}

async function getSlot(database: ShelfPostgresDatabase, { artifactId, slotName }: LiveSlotKey) {
  const result = await sql<LiveSlot>`
    select ${slotColumns} from shelf_live_slots
    where artifact_id = ${artifactId} and slot_name = ${slotName}
  `.execute(database);
  return result.rows[0];
}

function invalidSlot(message: string): ShelfCoreError {
  return new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function expiredSlotVersions(scope: RawBuilder<unknown>) {
  return sql`
      select version.artifact_id, version.slot_name, version.version
      from shelf_live_slots as slot
      cross join lateral (
        select version from shelf_live_slot_versions
        where artifact_id = slot.artifact_id and slot_name = slot.slot_name
        order by version desc offset (slot.retain_versions - 1) limit 1
      ) as cutoff
      join shelf_live_slot_versions as version on version.artifact_id = slot.artifact_id
        and version.slot_name = slot.slot_name and version.version < cutoff.version
      where ${scope}
        and not exists (
          select 1 from shelf_live_groups as pending
          where pending.artifact_id = slot.artifact_id and pending.sealed_at is null and pending.frozen
            and (pending.frozen_slots is null or pending.frozen_slots @> jsonb_build_array(
              jsonb_build_object('slotName', version.slot_name, 'version', version.version)
            ))
        )
  `;
}

async function expireSlotVersions(
  database: ShelfPostgresDatabase,
  candidates: RawBuilder<unknown>,
): Promise<void> {
  await sql`
    with candidates as (${candidates}), expired as (
      delete from shelf_live_slot_versions as version using candidates
      where version.artifact_id = candidates.artifact_id and version.slot_name = candidates.slot_name
        and version.version = candidates.version
      returning version.artifact_id, version.slot_name, actor_id, idempotency_key, request_hash, content_id
    ), recorded as (
      insert into shelf_live_expired_slot_keys (artifact_id, slot_name, actor_id, idempotency_key, request_hash)
      select artifact_id, slot_name, actor_id, idempotency_key, request_hash from expired
    )
    insert into shelf_content_purge_queue (content_id, artifact_id, queued_at, attempts)
    select distinct content_id, artifact_id, transaction_timestamp(), 0
    from expired where content_id is not null
    on conflict (content_id) do nothing
  `.execute(database);
}

export function pruneSlotVersions(
  database: ShelfPostgresDatabase,
  artifactId: string,
  slotName?: string,
): Promise<void> {
  const scope = sql`slot.artifact_id = ${artifactId}
    ${slotName === undefined ? sql`` : sql`and slot.slot_name = ${slotName}`}`;
  return expireSlotVersions(
    database,
    sql`
    ${expiredSlotVersions(scope)} for update of version skip locked
  `,
  );
}

export async function pruneSkippedSlotVersions(
  database: ShelfPostgresDatabase,
  limit: number,
): Promise<void> {
  await inTransaction(database, async (transaction) => {
    const { rows } = await sql<{ artifact_id: string }>`
      select artifact.artifact_id
      from shelf_live_artifacts as live
      join shelf_artifacts as artifact using (artifact_id)
      where artifact.deleted_at is null and exists (
        ${expiredSlotVersions(sql`slot.artifact_id = artifact.artifact_id`)}
      )
      order by artifact.artifact_id
      limit ${limit} for update of artifact skip locked
    `.execute(transaction);
    if (rows.length === 0) return;
    const artifactIds = rows.map(({ artifact_id }) => artifact_id);
    // Recheck frozen references after acquiring the same locks used by group writers.
    const scope = sql`slot.artifact_id = any(${artifactIds}::text[])`;
    await expireSlotVersions(
      transaction,
      sql`
      ${expiredSlotVersions(scope)}
      order by version.artifact_id, version.slot_name, version.version
      limit ${limit} for update of version skip locked
    `,
    );
  });
}

async function findSlotPush(
  database: ShelfPostgresDatabase,
  input: Parameters<LiveSlotRepository['findSlotPush']>[0],
) {
  const { artifactId, slotName, actorId, idempotencyKey, requestHash } = input;
  const {
    rows: [row],
  } = await sql<VersionRow>`
    select ${versionColumns} from shelf_live_slot_versions
    where artifact_id = ${artifactId} and slot_name = ${slotName}
      and actor_id = ${actorId} and idempotency_key = ${idempotencyKey}
  `.execute(database);
  if (row !== undefined) {
    checkRequestHash(row.requestHash, requestHash);
    return slotVersion(row);
  }
  const {
    rows: [expired],
  } = await sql<{ request_hash: string }>`
          select request_hash from shelf_live_expired_slot_keys
          where artifact_id = ${artifactId} and slot_name = ${slotName}
            and actor_id = ${actorId} and idempotency_key = ${idempotencyKey}
        `.execute(database);
  if (expired !== undefined) {
    checkRequestHash(expired.request_hash, requestHash);
    throw liveConflict('The original slot push succeeded, but its version expired.');
  }
  return undefined;
}

export function liveSlots(database: ShelfPostgresDatabase, leaseReads = false): LiveSlotRepository {
  return {
    declareSlot(input) {
      const { artifactId, slotName, schema, mode, rowCap, retainVersions, staleAfter } = input;
      return inTransaction(database, async (transaction) => {
        await lockLive(transaction, artifactId);
        const {
          rows: [budget],
        } = await sql<{ count: number; existing: boolean | null }>`
          select count(*)::int as count, bool_or(slot_name = ${slotName}) as existing
          from shelf_live_slots where artifact_id = ${artifactId}
        `.execute(transaction);
        if (budget && !budget.existing && budget.count >= LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT) {
          throw new ShelfCoreError(
            'LIVE_STATE_TOO_LARGE',
            `A live artifact can declare at most ${LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT} slots.`,
            { retryable: false },
          );
        }
        const result = await sql<LiveSlot>`
          insert into shelf_live_slots
            (artifact_id, slot_name, schema, mode, row_cap, retain_versions, stale_after_seconds)
          values (${artifactId}, ${slotName}, ${JSON.stringify(schema)}::jsonb, ${mode}, ${rowCap ?? LIVE_LIMITS.defaultSlotRowCap}, ${retainVersions ?? LIVE_LIMITS.defaultSlotRetainVersions}, ${staleAfter ?? null})
          on conflict (artifact_id, slot_name) do update
          set schema = excluded.schema, mode = excluded.mode
            ${rowCap === undefined ? sql`` : sql`, row_cap = excluded.row_cap`}
            ${retainVersions === undefined ? sql`` : sql`, retain_versions = excluded.retain_versions`}
            ${staleAfter === undefined ? sql`` : sql`, stale_after_seconds = excluded.stale_after_seconds`}
          returning ${slotColumns}
        `.execute(transaction);
        const slot = requireRow(result.rows[0]);
        await pruneSlotVersions(transaction, artifactId, slotName);
        return slot;
      });
    },
    async findUndeclaredSlot(artifactId, slotNames) {
      if (slotNames.length === 0) return undefined;
      const {
        rows: [missing],
      } = await sql<{ name: string }>`
        select name from unnest(${slotNames}::text[]) as requested(name)
        where not exists (
          select 1 from shelf_live_slots where artifact_id = ${artifactId} and slot_name = name
        )
        limit 1
      `.execute(database);
      return missing?.name;
    },
    getSlot(input) {
      return getSlot(database, input);
    },
    async listSlotSummaries(artifactId, slotName) {
      const result = await sql<LiveSlotSummary>`
        select slot.slot_name as "slotName", slot.mode, slot.row_cap as "rowCap",
          slot.retain_versions as "retainVersions",
          slot.stale_after_seconds as "staleAfter", latest.created_at as "createdAt",
          case when latest.version is not null
            then jsonb_build_object('version', latest.version, 'rowCount', latest.row_count)
          end as "latestVersion"
        from shelf_live_slots as slot
        left join lateral (
          select version, row_count, created_at from shelf_live_slot_versions
          where artifact_id = slot.artifact_id and slot_name = slot.slot_name
          order by version desc limit 1
        ) as latest on true
        where slot.artifact_id = ${artifactId}
          ${slotName === undefined ? sql`` : sql`and slot.slot_name = ${slotName}`}
        order by slot.slot_name
      `.execute(database);
      return result.rows;
    },
    async listSlotVersions({ artifactId, slotName, before, limit }) {
      const result = await sql<LiveSlotVersionSummary>`
        select version::float8 as version, row_count as "rowCount",
          actor_id as "actorId", created_at as "createdAt"
        from shelf_live_slot_versions where artifact_id = ${artifactId} and slot_name = ${slotName}
          ${before === undefined ? sql`` : sql`and version < ${before}`}
        order by version desc limit ${limit}
      `.execute(database);
      return result.rows;
    },
    async listSlotHeads(artifactId, names) {
      if (names.length === 0) return [];
      const { rows } = await sql<LiveSlotHead>`
        select slot.slot_name as "slotName", latest.version::float8 as version,
          latest.created_at as "createdAt", slot.stale_after_seconds as "staleAfter"
        from shelf_live_slots as slot
        left join lateral (
          select version, created_at from shelf_live_slot_versions
          where artifact_id = slot.artifact_id and slot_name = slot.slot_name
          order by version desc limit 1
        ) as latest on true
        where slot.artifact_id = ${artifactId} and slot.slot_name = any(${names}::text[])
        order by slot.slot_name
      `.execute(database);
      return rows;
    },
    pushSlotVersion(input) {
      const { artifactId, slotName, actorId, idempotencyKey, requestHash, payload, rowCount } =
        input;
      return inTransaction(database, async (transaction) => {
        await lockLive(transaction, artifactId);
        const existing = await findSlotPush(transaction, input);
        if (existing !== undefined) {
          return { version: existing, replayed: true };
        }
        const slot = await getSlot(transaction, input);
        if (slot === undefined) throw invalidSlot('The slot has not been declared.');
        if (!Number.isInteger(rowCount) || rowCount < 0 || rowCount > slot.rowCap) {
          throw invalidSlot('The payload row count is outside the slot limit.');
        }
        const inlineRows = 'inlineRows' in payload ? JSON.stringify(payload.inlineRows) : null;
        if (
          'inlineRows' in payload &&
          (payload.inlineRows.length !== rowCount ||
            Buffer.byteLength(inlineRows ?? '') > 256 * 1024)
        ) {
          throw invalidSlot('The inline payload has an invalid row count or exceeds 256 KiB.');
        }
        const result = await sql<VersionRow>`
          insert into shelf_live_slot_versions
            (artifact_id, slot_name, version, actor_id, idempotency_key, request_hash,
              inline_rows, content_id, content_hash, byte_count, row_count, created_at)
          values (
            ${artifactId}, ${slotName}, (
              select coalesce(max(version), 0) + 1 from shelf_live_slot_versions
              where artifact_id = ${artifactId} and slot_name = ${slotName}
            ),
            ${actorId}, ${idempotencyKey}, ${requestHash}, ${inlineRows}::jsonb,
            ${'contentId' in payload ? payload.contentId : null},
            ${'contentHash' in payload ? payload.contentHash : null},
            ${'byteCount' in payload ? payload.byteCount : null}, ${rowCount}, clock_timestamp()
          )
          returning ${versionColumns}
        `.execute(transaction);
        const version = slotVersion(requireRow(result.rows[0]));
        await pruneSlotVersions(transaction, artifactId, slotName);
        await touchArtifact(transaction, artifactId, version.createdAt);
        return { version, replayed: false };
      });
    },
    findSlotPush(input) {
      return findSlotPush(database, input);
    },
    async readSlotVersion({ artifactId, slotName, version }) {
      const {
        rows: [row],
      } = await sql<VersionRow>`
        select ${versionColumns} from shelf_live_slot_versions
        where artifact_id = ${artifactId} and slot_name = ${slotName}
          ${version === undefined ? sql`` : sql`and version = ${version}`}
        order by version desc limit 1
        ${leaseReads ? sql`for key share` : sql``}
      `.execute(database);
      return row === undefined ? undefined : slotVersion(row);
    },
    async readSlotReferences(artifactId, slotNames) {
      if (slotNames.length === 0) return [];
      const result = await sql<LiveSlotReference>`
        select names.slot_name as "slotName", latest.version::float8 as version
        from unnest(${slotNames}::text[]) as names(slot_name)
        cross join lateral (
          select version from shelf_live_slot_versions
          where artifact_id = ${artifactId} and slot_name = names.slot_name
          order by version desc limit 1
        ) as latest
      `.execute(database);
      return result.rows;
    },
  };
}
