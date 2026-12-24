import type {
  CommitShareCreateInput,
  CommitShareCreateOutcome,
  EstablishProtectedSessionOutcome,
  ResolvedStoredShare,
  RevokeShareOutcome,
  ShareCreateIdempotencyNamespace,
  ShareCreateIdempotencyRecord,
  ShareRepository,
  StoredArtifact,
  StoredArtifactRevision,
  StoredShare,
  StoredShareRevision,
  StoredShareRevisionNumber,
} from '@shelf/core';
import { ArtifactNotFoundError } from '@shelf/core';
import { sql, type Transaction } from 'kysely';

import type {
  RevisionRow,
  ShareTable,
  ShelfPostgresDatabase,
  ShelfPostgresSchema,
} from './database.js';
import { autoTrashDeadline } from './retention-deadline.js';

type DatabaseExecutor = ShelfPostgresDatabase | Transaction<ShelfPostgresSchema>;

type ArtifactWithLatestRow = RevisionRow & {
  artifact_name: string;
  artifact_kind: 'file' | 'folder' | 'live';
  artifact_live_type: NonNullable<StoredArtifact['liveType']> | null;
  artifact_created_at: Date;
  artifact_updated_at: Date;
  artifact_retention_mode: 'automatic' | 'keep';
  artifact_auto_trash_at: Date | null;
};

function parsePublisherMetadata(value: unknown): Record<string, string> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.values(value).some((item) => typeof item !== 'string')
  ) {
    throw new Error('Stored publisher metadata is invalid.');
  }
  return value as Record<string, string>;
}

function safeInteger(value: string, options: { positive: boolean }): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || (options.positive ? parsed < 1 : parsed < 0)) {
    throw new Error('Stored revision numeric value is invalid.');
  }
  return parsed;
}

function storedRevision(row: RevisionRow): StoredArtifactRevision {
  const provenance =
    row.provenance_classification === 'direct-publish' &&
    row.operation === 'file.publish' &&
    row.source_revision_id === null
      ? {
          classification: 'direct-publish' as const,
          observed: { actorId: row.actor_id, operation: 'file.publish' as const },
        }
      : row.provenance_classification === 'restore' &&
          row.operation === 'revision.restore' &&
          row.source_revision_id !== null
        ? {
            classification: 'restore' as const,
            observed: { actorId: row.actor_id, operation: 'revision.restore' as const },
            source: { revisionId: row.source_revision_id },
          }
        : undefined;
  if (provenance === undefined) throw new Error('Stored revision provenance is invalid.');

  const common = {
    revisionId: row.revision_id,
    revisionNumber: safeInteger(row.revision_number, { positive: true }),
    contentHash: row.content_hash,
    createdAt: row.created_at.toISOString(),
    provenance,
    publisherMetadata: parsePublisherMetadata(row.publisher_metadata),
  };
  if (row.kind === 'folder' || row.kind === 'live') {
    return {
      ...common,
      kind: 'folder',
      rootName: row.original_file_name,
      byteCount: safeInteger(row.total_byte_count, { positive: false }),
      fileCount: row.file_count,
    };
  }
  return {
    ...common,
    kind: 'file',
    originalFileName: row.original_file_name,
    mediaType: row.media_type,
    byteCount: safeInteger(row.byte_count, { positive: true }),
    fileCount: 1,
  };
}

function storedArtifact(row: ArtifactWithLatestRow): StoredArtifact {
  return {
    installationId: row.installation_id,
    workspaceId: row.workspace_id,
    artifactId: row.artifact_id,
    kind: row.artifact_kind === 'live' ? 'folder' : row.artifact_kind,
    ...(row.artifact_live_type === null ? {} : { liveType: row.artifact_live_type }),
    name: row.artifact_name,
    createdAt: row.artifact_created_at.toISOString(),
    updatedAt: row.artifact_updated_at.toISOString(),
    retentionMode: row.artifact_retention_mode,
    autoTrashAt: row.artifact_auto_trash_at?.toISOString() ?? null,
    latestRevision: storedRevision(row),
  };
}

function storedShare(row: ShareTable): StoredShare {
  const target =
    row.target_mode === 'pinned' && row.target_revision_id !== null
      ? { mode: 'pinned' as const, revisionId: row.target_revision_id }
      : row.target_mode === 'latest' && row.target_revision_id === null
        ? { mode: 'latest' as const }
        : undefined;
  if (target === undefined) throw new Error('Stored share target is invalid.');
  return {
    apiVersion: 'v1',
    installationId: row.installation_id,
    workspaceId: row.workspace_id,
    shareId: row.share_id,
    artifactId: row.artifact_id,
    visibility: row.visibility,
    accessType: row.access_type,
    commentPolicy: row.comment_policy ?? 'off',
    revisionAccess: row.revision_access ?? 'target-only',
    historyFromRevisionNumber:
      row.history_from_revision_number === null
        ? null
        : safeInteger(row.history_from_revision_number, { positive: true }),
    publicCode: row.public_code,
    target,
    createdByActorId: row.created_by_actor_id,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
    maxSessions: row.max_sessions,
    sessionsUsed: safeInteger(row.sessions_used, { positive: false }),
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokedByActorId: row.revoked_by_actor_id,
  };
}

async function findArtifact(
  database: DatabaseExecutor,
  artifactId: string,
): Promise<StoredArtifact | undefined> {
  const row = await database
    .selectFrom('shelf_artifacts as artifact')
    .innerJoin('shelf_revisions as revision', (join) =>
      join
        .onRef('revision.revision_id', '=', 'artifact.latest_revision_id')
        .onRef('revision.installation_id', '=', 'artifact.installation_id')
        .onRef('revision.workspace_id', '=', 'artifact.workspace_id')
        .onRef('revision.artifact_id', '=', 'artifact.artifact_id'),
    )
    .selectAll('revision')
    .select([
      'artifact.name as artifact_name',
      'artifact.kind as artifact_kind',
      sql<NonNullable<
        StoredArtifact['liveType']
      > | null>`(select live_type from shelf_live_artifacts where artifact_id = artifact.artifact_id)`.as(
        'artifact_live_type',
      ),
      'artifact.created_at as artifact_created_at',
      'artifact.updated_at as artifact_updated_at',
      'artifact.retention_mode as artifact_retention_mode',
      'artifact.auto_trash_at as artifact_auto_trash_at',
    ])
    .where('artifact.artifact_id', '=', artifactId)
    .where('artifact.deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : storedArtifact(row);
}

async function findRevision(
  database: DatabaseExecutor,
  revisionId: string,
): Promise<StoredShareRevision | undefined> {
  const row = await database
    .selectFrom('shelf_revisions as revision')
    .innerJoin('shelf_artifacts as artifact', (join) =>
      join
        .onRef('artifact.installation_id', '=', 'revision.installation_id')
        .onRef('artifact.workspace_id', '=', 'revision.workspace_id')
        .onRef('artifact.artifact_id', '=', 'revision.artifact_id'),
    )
    .selectAll('revision')
    .where('revision.revision_id', '=', revisionId)
    .where('artifact.deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined
    ? undefined
    : {
        installationId: row.installation_id,
        workspaceId: row.workspace_id,
        artifactId: row.artifact_id,
        revision: storedRevision(row),
      };
}

async function findShare(
  database: DatabaseExecutor,
  shareId: string,
): Promise<StoredShare | undefined> {
  const row = await database
    .selectFrom('shelf_shares')
    .selectAll()
    .where('share_id', '=', shareId)
    .executeTakeFirst();
  return row === undefined ? undefined : storedShare(row);
}

async function findIdempotency(
  database: DatabaseExecutor,
  namespace: ShareCreateIdempotencyNamespace,
): Promise<ShareCreateIdempotencyRecord | undefined> {
  const row = await database
    .selectFrom('shelf_share_idempotency as idempotency')
    .innerJoin('shelf_shares as share', (join) =>
      join
        .onRef('share.share_id', '=', 'idempotency.share_id')
        .onRef('share.installation_id', '=', 'idempotency.installation_id')
        .onRef('share.workspace_id', '=', 'idempotency.workspace_id')
        .onRef('share.created_by_actor_id', '=', 'idempotency.actor_id'),
    )
    .selectAll('share')
    .select('idempotency.fingerprint')
    .where('idempotency.installation_id', '=', namespace.installationId)
    .where('idempotency.workspace_id', '=', namespace.workspaceId)
    .where('idempotency.actor_id', '=', namespace.actorId)
    .where('idempotency.operation', '=', namespace.operation)
    .where('idempotency.client_key', '=', namespace.key)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { fingerprint, ...share } = row;
  return { fingerprint, result: storedShare(share) };
}

function shareValues(result: StoredShare, purpose: CommitShareCreateInput['purpose']): ShareTable {
  const retentionRole: ShareTable['retention_role'] =
    purpose === 'artifact-default'
      ? 'default'
      : purpose === 'artifact-recovery'
        ? 'recovery-lease'
        : 'custom';
  return {
    share_id: result.shareId,
    installation_id: result.installationId,
    workspace_id: result.workspaceId,
    artifact_id: result.artifactId,
    visibility: result.visibility,
    access_type: result.accessType,
    comment_policy: result.commentPolicy ?? 'off',
    comment_post_count: 0,
    revision_access: result.revisionAccess ?? 'target-only',
    history_from_revision_number:
      result.historyFromRevisionNumber === undefined || result.historyFromRevisionNumber === null
        ? null
        : String(result.historyFromRevisionNumber),
    public_code: result.publicCode,
    target_mode: result.target.mode,
    target_revision_id: result.target.mode === 'pinned' ? result.target.revisionId : null,
    created_by_actor_id: result.createdByActorId,
    created_at: new Date(result.createdAt),
    expires_at: result.expiresAt === null ? null : new Date(result.expiresAt),
    max_sessions: result.maxSessions,
    sessions_used: String(result.sessionsUsed),
    revoked_at: result.revokedAt === null ? null : new Date(result.revokedAt),
    revoked_by_actor_id: result.revokedByActorId,
    is_default: purpose === 'artifact-default',
    retention_role: retentionRole,
  };
}

async function refreshArtifactAutoTrash(
  database: DatabaseExecutor,
  request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    now: Date;
    alreadyInactive?: boolean;
  },
): Promise<void> {
  const activityAt = sql<Date>`case when shelf_artifacts.kind = 'live' then greatest(shelf_artifacts.updated_at, ${request.now}::timestamptz)
    else ${request.now}::timestamptz end`;
  let update = database
    .updateTable('shelf_artifacts')
    .set({
      auto_trash_at: sql<Date | null>`
        case when retention_mode = 'keep' then null
          else ${autoTrashDeadline(activityAt)}
        end
      `,
    })
    .where('installation_id', '=', request.installationId)
    .where('workspace_id', '=', request.workspaceId)
    .where('artifact_id', '=', request.artifactId)
    .where('deleted_at', 'is', null);
  if (request.alreadyInactive) update = update.where('kind', '!=', 'live');
  await update.execute();
}

function isPublicCodeConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505' &&
    'constraint' in error &&
    error.constraint === 'shelf_shares_public_code_unique_idx'
  );
}

function isDefaultConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505' &&
    'constraint' in error &&
    error.constraint === 'shelf_shares_active_default_unique_idx'
  );
}

async function resolveTarget(
  database: DatabaseExecutor,
  selector: { shareId: string } | { publicCode: string },
): Promise<ResolvedStoredShare | undefined> {
  let query = database
    .selectFrom('shelf_shares as share')
    .innerJoin('shelf_artifacts as artifact', (join) =>
      join
        .onRef('artifact.installation_id', '=', 'share.installation_id')
        .onRef('artifact.workspace_id', '=', 'share.workspace_id')
        .onRef('artifact.artifact_id', '=', 'share.artifact_id'),
    )
    .innerJoin('shelf_revisions as latest_revision', (join) =>
      join
        .onRef('latest_revision.installation_id', '=', 'artifact.installation_id')
        .onRef('latest_revision.workspace_id', '=', 'artifact.workspace_id')
        .onRef('latest_revision.artifact_id', '=', 'artifact.artifact_id')
        .onRef('latest_revision.revision_id', '=', 'artifact.latest_revision_id'),
    )
    .leftJoin('shelf_revisions as pinned_revision', (join) =>
      join
        .onRef('pinned_revision.installation_id', '=', 'share.installation_id')
        .onRef('pinned_revision.workspace_id', '=', 'share.workspace_id')
        .onRef('pinned_revision.artifact_id', '=', 'share.artifact_id')
        .onRef('pinned_revision.revision_id', '=', 'share.target_revision_id'),
    )
    .select([
      sql<ShareTable>`to_jsonb(share)`.as('share'),
      sql<ArtifactWithLatestRow>`jsonb_build_object(
        'artifact_name', artifact.name,
        'artifact_kind', artifact.kind,
        'artifact_live_type', (select live_type from shelf_live_artifacts where artifact_id = artifact.artifact_id),
        'artifact_created_at', artifact.created_at,
        'artifact_updated_at', artifact.updated_at,
        'artifact_retention_mode', artifact.retention_mode,
        'artifact_auto_trash_at', artifact.auto_trash_at
      ) || to_jsonb(latest_revision)`.as('artifact'),
      sql<RevisionRow | null>`to_jsonb(pinned_revision)`.as('pinned_revision'),
      'share.created_at as share_created_at',
      'share.expires_at as share_expires_at',
      'share.revoked_at as share_revoked_at',
      'share.sessions_used as share_sessions_used',
      'share.history_from_revision_number as share_history_from_revision_number',
      'artifact.created_at as artifact_created_at',
      'artifact.updated_at as artifact_updated_at',
      'artifact.auto_trash_at as artifact_auto_trash_at',
      'latest_revision.revision_number as latest_revision_number',
      'latest_revision.byte_count as latest_revision_byte_count',
      'latest_revision.total_byte_count as latest_revision_total_byte_count',
      'latest_revision.created_at as latest_revision_created_at',
      'pinned_revision.revision_number as pinned_revision_number',
      'pinned_revision.byte_count as pinned_revision_byte_count',
      'pinned_revision.total_byte_count as pinned_revision_total_byte_count',
      'pinned_revision.created_at as pinned_revision_created_at',
    ])
    .where('artifact.deleted_at', 'is', null);

  query =
    'shareId' in selector
      ? query.where('share.share_id', '=', selector.shareId)
      : query
          .where('share.access_type', '=', 'public')
          .where('share.public_code', '=', selector.publicCode);
  const row = await query.executeTakeFirst();
  if (row === undefined) return undefined;

  const share = storedShare({
    ...row.share,
    created_at: row.share_created_at,
    expires_at: row.share_expires_at,
    revoked_at: row.share_revoked_at,
    sessions_used: row.share_sessions_used,
    history_from_revision_number: row.share_history_from_revision_number,
  });
  const artifactRow = {
    ...row.artifact,
    created_at: row.latest_revision_created_at,
    revision_number: row.latest_revision_number,
    byte_count: row.latest_revision_byte_count,
    total_byte_count: row.latest_revision_total_byte_count,
    artifact_created_at: row.artifact_created_at,
    artifact_updated_at: row.artifact_updated_at,
    artifact_auto_trash_at: row.artifact_auto_trash_at,
  };
  let selectedRevision: RevisionRow;
  if (share.target.mode === 'pinned') {
    if (
      row.pinned_revision === null ||
      row.pinned_revision_created_at === null ||
      row.pinned_revision_number === null ||
      row.pinned_revision_byte_count === null ||
      row.pinned_revision_total_byte_count === null
    ) {
      return undefined;
    }
    selectedRevision = {
      ...row.pinned_revision,
      created_at: row.pinned_revision_created_at,
      revision_number: row.pinned_revision_number,
      byte_count: row.pinned_revision_byte_count,
      total_byte_count: row.pinned_revision_total_byte_count,
    };
  } else {
    selectedRevision = artifactRow;
  }
  const artifact = storedArtifact(artifactRow);
  return {
    share,
    artifact,
    revision: {
      installationId: selectedRevision.installation_id,
      workspaceId: selectedRevision.workspace_id,
      artifactId: selectedRevision.artifact_id,
      revision: storedRevision(selectedRevision),
    },
  };
}

export class PostgresShareRepository implements ShareRepository {
  readonly #database: ShelfPostgresDatabase;

  constructor(database: ShelfPostgresDatabase) {
    this.#database = database;
  }

  findArtifactForShare(artifactId: string): Promise<StoredArtifact | undefined> {
    return findArtifact(this.#database, artifactId);
  }

  findRevisionForShare(revisionId: string): Promise<StoredShareRevision | undefined> {
    return findRevision(this.#database, revisionId);
  }

  async findManagedRevisionNumbers(request: {
    installationId: string;
    workspaceId: string;
    revisionIds: readonly string[];
  }): Promise<StoredShareRevisionNumber[]> {
    if (request.revisionIds.length === 0) return [];
    const rows = await this.#database
      .selectFrom('shelf_revisions')
      .select(['artifact_id', 'revision_id', 'revision_number'])
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('revision_id', 'in', [...request.revisionIds])
      .execute();
    return rows.map((row) => ({
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      revisionNumber: safeInteger(row.revision_number, { positive: true }),
    }));
  }

  findCreateIdempotency(
    namespace: ShareCreateIdempotencyNamespace,
  ): Promise<ShareCreateIdempotencyRecord | undefined> {
    return findIdempotency(this.#database, namespace);
  }

  async rewriteCreateIdempotencyFingerprint(request: {
    namespace: ShareCreateIdempotencyNamespace;
    fingerprint: string;
  }): Promise<void> {
    await this.#database
      .updateTable('shelf_share_idempotency')
      .set({ fingerprint: request.fingerprint })
      .where('installation_id', '=', request.namespace.installationId)
      .where('workspace_id', '=', request.namespace.workspaceId)
      .where('actor_id', '=', request.namespace.actorId)
      .where('operation', '=', request.namespace.operation)
      .where('client_key', '=', request.namespace.key)
      .execute();
  }

  async commitCreate(input: CommitShareCreateInput): Promise<CommitShareCreateOutcome> {
    try {
      return await this.#database.transaction().execute(async (transaction) => {
        const artifact = await transaction
          .selectFrom('shelf_artifacts')
          .select('artifact_id')
          .where('installation_id', '=', input.result.installationId)
          .where('workspace_id', '=', input.result.workspaceId)
          .where('artifact_id', '=', input.result.artifactId)
          .where('deleted_at', 'is', null)
          .forKeyShare()
          .executeTakeFirst();
        if (artifact === undefined) throw new ArtifactNotFoundError();
        const claim = await transaction
          .insertInto('shelf_share_idempotency')
          .values({
            installation_id: input.namespace.installationId,
            workspace_id: input.namespace.workspaceId,
            actor_id: input.namespace.actorId,
            operation: input.namespace.operation,
            client_key: input.namespace.key,
            fingerprint: input.fingerprint,
            share_id: input.result.shareId,
            created_at: sql`transaction_timestamp()`,
          })
          .onConflict((conflict) =>
            conflict
              .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
              .doNothing(),
          )
          .returning('share_id')
          .executeTakeFirst();

        if (claim !== undefined) {
          const inserted = await transaction
            .insertInto('shelf_shares')
            .values(shareValues(input.result, input.purpose))
            .returningAll()
            .executeTakeFirstOrThrow();
          if (inserted.retention_role === 'custom') {
            await refreshArtifactAutoTrash(transaction, {
              installationId: inserted.installation_id,
              workspaceId: inserted.workspace_id,
              artifactId: inserted.artifact_id,
              now: inserted.created_at,
            });
          }
          return { status: 'committed', result: storedShare(inserted) };
        }

        const existing = await findIdempotency(transaction, input.namespace);
        if (existing === undefined) {
          throw new Error('Share idempotency claim disappeared during creation.');
        }
        return existing.fingerprint === input.fingerprint
          ? { status: 'replayed', result: existing.result }
          : { status: 'conflict' };
      });
    } catch (error) {
      if (isPublicCodeConflict(error)) return { status: 'public-code-conflict' };
      if (isDefaultConflict(error)) return { status: 'default-conflict' };
      throw error;
    }
  }

  async listShares(request: {
    installationId: string;
    workspaceId: string;
    limit: number;
    after?: { createdAt: string; shareId: string };
  }): Promise<{ items: StoredShare[]; next?: { createdAt: string; shareId: string } }> {
    let query = this.#database
      .selectFrom('shelf_shares')
      .selectAll()
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId);
    if (request.after !== undefined) {
      const after = request.after;
      const createdAt = new Date(after.createdAt);
      query = query.where((expressions) =>
        expressions.or([
          expressions('created_at', '<', createdAt),
          expressions.and([
            expressions('created_at', '=', createdAt),
            expressions('share_id', '>', after.shareId),
          ]),
        ]),
      );
    }
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('share_id', 'asc')
      .limit(request.limit + 1)
      .execute();
    const hasMore = rows.length > request.limit;
    const items = rows.slice(0, request.limit).map(storedShare);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined
        ? { next: { createdAt: last.createdAt, shareId: last.shareId } }
        : {}),
    };
  }

  async findArtifactDefaultShares(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
  }) {
    const canonical = this.#database
      .selectFrom('shelf_shares')
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('artifact_id', '=', request.artifactId)
      .where('target_mode', '=', 'latest')
      .where('expires_at', 'is', null)
      .where('max_sessions', 'is', null)
      .where('is_default', '=', true);
    const [protectedRow, publicRow, generationRows] = await Promise.all([
      canonical
        .selectAll()
        .where('access_type', '=', 'protected')
        .where('revoked_at', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('share_id', 'asc')
        .limit(1)
        .executeTakeFirst(),
      canonical
        .selectAll()
        .where('access_type', '=', 'public')
        .where('revoked_at', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('share_id', 'asc')
        .limit(1)
        .executeTakeFirst(),
      canonical
        .select('access_type')
        .select((expression) => expression.fn.countAll<number>().as('generation_count'))
        .groupBy('access_type')
        .execute(),
    ]);
    const protectedShare = protectedRow === undefined ? undefined : storedShare(protectedRow);
    const publicShare = publicRow === undefined ? undefined : storedShare(publicRow);
    const generations = { protected: 0, public: 0 };
    for (const row of generationRows) generations[row.access_type] = Number(row.generation_count);
    return {
      ...(protectedShare === undefined ? {} : { protected: protectedShare }),
      ...(publicShare === undefined ? {} : { public: publicShare }),
      generations,
    };
  }

  findShare(shareId: string): Promise<StoredShare | undefined> {
    return findShare(this.#database, shareId);
  }

  async findShareByPublicCode(publicCode: string): Promise<StoredShare | undefined> {
    const row = await this.#database
      .selectFrom('shelf_shares')
      .selectAll()
      .where('access_type', '=', 'public')
      .where('public_code', '=', publicCode)
      .executeTakeFirst();
    return row === undefined ? undefined : storedShare(row);
  }

  async findSharesByIds(request: {
    installationId: string;
    workspaceId: string;
    shareIds: readonly string[];
  }): Promise<StoredShare[]> {
    if (request.shareIds.length === 0) return [];
    const rows = await this.#database
      .selectFrom('shelf_shares')
      .selectAll()
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('share_id', 'in', [...request.shareIds])
      .execute();
    return rows.map(storedShare);
  }

  revokeShare(request: {
    installationId: string;
    workspaceId: string;
    shareId: string;
    revokedByActorId: string;
    revokedAt: string;
  }): Promise<RevokeShareOutcome> {
    return this.#database.transaction().execute(async (transaction) => {
      const updated = await transaction
        .updateTable('shelf_shares')
        .set({
          revoked_at: new Date(request.revokedAt),
          revoked_by_actor_id: request.revokedByActorId,
        })
        .where('installation_id', '=', request.installationId)
        .where('workspace_id', '=', request.workspaceId)
        .where('share_id', '=', request.shareId)
        .where('revoked_at', 'is', null)
        .returningAll()
        .executeTakeFirst();
      if (updated !== undefined) {
        if (updated.retention_role === 'custom') {
          const now = new Date(request.revokedAt);
          await refreshArtifactAutoTrash(transaction, {
            installationId: updated.installation_id,
            workspaceId: updated.workspace_id,
            artifactId: updated.artifact_id,
            now,
            alreadyInactive:
              (updated.expires_at !== null && updated.expires_at <= now) ||
              (updated.max_sessions !== null &&
                safeInteger(updated.sessions_used, { positive: false }) >= updated.max_sessions),
          });
        }
        return { status: 'revoked', result: storedShare(updated) };
      }
      const existing = await transaction
        .selectFrom('shelf_shares')
        .selectAll()
        .where('installation_id', '=', request.installationId)
        .where('workspace_id', '=', request.workspaceId)
        .where('share_id', '=', request.shareId)
        .executeTakeFirst();
      return existing === undefined
        ? { status: 'not-found' }
        : { status: 'already-revoked', result: storedShare(existing) };
    });
  }

  async setCommentPolicy(request: {
    installationId: string;
    workspaceId: string;
    shareId: string;
    commentPolicy: 'off' | 'private' | 'shared';
  }) {
    const row = await this.#database
      .updateTable('shelf_shares')
      .set({ comment_policy: request.commentPolicy })
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('share_id', '=', request.shareId)
      .returningAll()
      .executeTakeFirst();
    return row === undefined
      ? { status: 'not-found' as const }
      : { status: 'updated' as const, result: storedShare(row) };
  }

  resolveShareTarget(shareId: string): Promise<ResolvedStoredShare | undefined> {
    return resolveTarget(this.#database, { shareId });
  }

  resolvePublicShareTarget(publicCode: string): Promise<ResolvedStoredShare | undefined> {
    return resolveTarget(this.#database, { publicCode });
  }

  async establishProtectedSession(request: {
    shareId: string;
    sessionId: string;
    now: string;
    receiptExpiresAt: string;
  }): Promise<EstablishProtectedSessionOutcome> {
    const now = new Date(request.now);
    const receiptExpiresAt = new Date(request.receiptExpiresAt);
    if (
      !Number.isFinite(now.getTime()) ||
      !Number.isFinite(receiptExpiresAt.getTime()) ||
      receiptExpiresAt <= now
    ) {
      throw new Error('Protected session establishment timestamps are invalid.');
    }

    await sql`
      delete from shelf_share_session_receipts
      where (share_id, session_id) in (
        select share_id, session_id
        from shelf_share_session_receipts
        where share_id = ${request.shareId}
          and receipt_expires_at <= ${now}
        order by receipt_expires_at, session_id
        limit 100
      )
    `.execute(this.#database);

    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom('shelf_shares')
        .selectAll()
        .where('share_id', '=', request.shareId)
        .forUpdate()
        .executeTakeFirst();
      if (
        row === undefined ||
        row.access_type !== 'protected' ||
        row.revoked_at !== null ||
        (row.expires_at !== null && row.expires_at <= now)
      ) {
        return { status: 'unavailable' };
      }

      const liveReceipt = await transaction
        .selectFrom('shelf_share_session_receipts')
        .selectAll()
        .where('share_id', '=', request.shareId)
        .where('session_id', '=', request.sessionId)
        .where('receipt_expires_at', '>', now)
        .executeTakeFirst();
      if (liveReceipt !== undefined) {
        return {
          status: 'reused',
          result: {
            share: storedShare(row),
            sessionId: liveReceipt.session_id,
            establishedAt: liveReceipt.established_at.toISOString(),
            receiptExpiresAt: liveReceipt.receipt_expires_at.toISOString(),
          },
        };
      }

      const sessionsUsed = safeInteger(row.sessions_used, { positive: false });
      if (row.max_sessions !== null && sessionsUsed >= row.max_sessions) {
        return { status: 'unavailable' };
      }
      const updated = await transaction
        .updateTable('shelf_shares')
        .set({ sessions_used: sql`sessions_used + 1` })
        .where('share_id', '=', request.shareId)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (
        updated.retention_role === 'custom' &&
        updated.max_sessions !== null &&
        safeInteger(updated.sessions_used, { positive: false }) >= updated.max_sessions
      ) {
        await refreshArtifactAutoTrash(transaction, {
          installationId: updated.installation_id,
          workspaceId: updated.workspace_id,
          artifactId: updated.artifact_id,
          now,
        });
      }
      await transaction
        .insertInto('shelf_share_session_receipts')
        .values({
          share_id: request.shareId,
          session_id: request.sessionId,
          established_at: now,
          receipt_expires_at: receiptExpiresAt,
        })
        .onConflict((conflict) =>
          conflict.columns(['share_id', 'session_id']).doUpdateSet({
            established_at: now,
            receipt_expires_at: receiptExpiresAt,
          }),
        )
        .execute();
      return {
        status: 'established',
        result: {
          share: storedShare(updated),
          sessionId: request.sessionId,
          establishedAt: request.now,
          receiptExpiresAt: request.receiptExpiresAt,
        },
      };
    });
  }
}
