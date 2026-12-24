import type {
  ArtifactCatalogRepository,
  ArtifactDeletionRepository,
  ArtifactLifecycleRepository,
  ArtifactRecoveryIdempotencyNamespace,
  ArtifactRetentionRepository,
  CommitFolderPublishInput,
  CommitFolderPublishOutcome,
  CommitPublishInput,
  CommitPublishOutcome,
  CommitRestoreInput,
  CommitRestoreOutcome,
  FolderIdempotencyRecord,
  FolderRevisionRepository,
  IdempotencyNamespace,
  IdempotencyRecord,
  LiveArtifactLifecycleHooks,
  LiveGroupBoundary,
  RecoverArtifactOutcome,
  RestoreIdempotencyNamespace,
  RestoreIdempotencyRecord,
  RevisionComparisonRepository,
  RevisionRepository,
  StoredArtifact,
  StoredArtifactDeletionState,
  StoredArtifactRevision,
  StoredFolderEntry,
  StoredFolderPublish,
  StoredFolderRestore,
  StoredFolderRevision,
  StoredPublish,
  StoredRestore,
  StoredRevision,
  StoredTrashedArtifact,
} from '@shelf/core';
import { AuthorizationDeniedError, initialArtifactNameFromFileName } from '@shelf/core';
import { sql, type Transaction } from 'kysely';

import type { RevisionRow, ShelfPostgresDatabase, ShelfPostgresSchema } from './database.js';
import { createPostgresLiveRepositories } from './live/repositories.js';
import { autoTrashDeadline } from './retention-deadline.js';

type DatabaseExecutor = ShelfPostgresDatabase | Transaction<ShelfPostgresSchema>;

interface StoredRecoveryIdempotency {
  fingerprint: string;
  artifact: StoredArtifact;
  liveBoundary?: LiveGroupBoundary;
}

function replayRecovery(
  stored: StoredRecoveryIdempotency,
  fingerprint: string,
): RecoverArtifactOutcome {
  const { fingerprint: original, ...result } = stored;
  return original === fingerprint ? { status: 'replayed', ...result } : { status: 'conflict' };
}

async function sealLiveBeforeTrash(
  transaction: Transaction<ShelfPostgresSchema>,
  artifactId: string,
  hook: LiveArtifactLifecycleHooks['beforeTrash'],
): Promise<void> {
  let cleanup: (() => Promise<void>) | undefined;
  await sql`savepoint seal_before_trash`.execute(transaction);
  try {
    await hook.seal(createPostgresLiveRepositories(transaction), artifactId, (onRollback) => {
      cleanup = onRollback;
    });
  } catch (error) {
    // Leave the unsealed group durable so recovery can try again.
    await sql`rollback to savepoint seal_before_trash`.execute(transaction);
    await cleanup?.();
    hook.onError(error);
  }
  await sql`release savepoint seal_before_trash`.execute(transaction);
}

function parsePublisherMetadata(value: unknown): StoredRevision['publisherMetadata'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Stored publisher metadata is invalid.');
  }
  const entries = Object.entries(value);
  if (entries.some((entry) => typeof entry[1] !== 'string')) {
    throw new Error('Stored publisher metadata is invalid.');
  }
  return Object.fromEntries(entries) as StoredRevision['publisherMetadata'];
}

function parseByteCount(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('Stored content byte count is invalid.');
  }
  return parsed;
}

function parseNonNegativeByteCount(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('Stored aggregate byte count is invalid.');
  }
  return parsed;
}

function parseRevisionNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('Stored revision number is invalid.');
  }
  return parsed;
}

function storedArtifactRevision(row: RevisionRow): StoredArtifactRevision {
  if (row.kind !== 'file') {
    return {
      kind: row.kind,
      revisionId: row.revision_id,
      revisionNumber: parseRevisionNumber(row.revision_number),
      rootName: row.original_file_name,
      contentHash: row.content_hash,
      byteCount: parseNonNegativeByteCount(row.total_byte_count),
      fileCount: row.file_count,
      createdAt: row.created_at.toISOString(),
      provenance: storedProvenance(row),
      publisherMetadata: parsePublisherMetadata(row.publisher_metadata),
    };
  }
  const publish = storedRevision(row);
  return {
    kind: 'file',
    revisionId: publish.revisionId,
    revisionNumber: parseRevisionNumber(row.revision_number),
    originalFileName: publish.originalFileName,
    mediaType: publish.mediaType,
    contentHash: publish.content.contentHash,
    byteCount: publish.content.byteCount,
    fileCount: 1,
    createdAt: row.created_at.toISOString(),
    provenance: publish.provenance,
    publisherMetadata: publish.publisherMetadata,
  };
}

type ArtifactWithLatestRow = RevisionRow & {
  artifact_name: string;
  artifact_kind: 'file' | 'folder' | 'live';
  live_type: NonNullable<StoredArtifact['liveType']> | null;
  artifact_created_at: Date;
  artifact_updated_at: Date;
  artifact_retention_mode: 'automatic' | 'keep';
  artifact_auto_trash_at: Date | null;
};

type ArtifactDeletionRow = ArtifactWithLatestRow & {
  artifact_deleted_at: Date | null;
  artifact_recoverable_until: Date | null;
  artifact_deletion_reason: 'manual' | 'retention' | null;
};

function storedArtifact(row: ArtifactWithLatestRow): StoredArtifact {
  return {
    installationId: row.installation_id,
    workspaceId: row.workspace_id,
    artifactId: row.artifact_id,
    kind: row.artifact_kind,
    ...(row.live_type === null ? {} : { liveType: row.live_type }),
    name: row.artifact_name,
    createdAt: row.artifact_created_at.toISOString(),
    updatedAt: row.artifact_updated_at.toISOString(),
    retentionMode: row.artifact_retention_mode,
    autoTrashAt: row.artifact_auto_trash_at?.toISOString() ?? null,
    latestRevision: storedArtifactRevision(row),
  };
}

async function findArtifactDeletionState(
  database: DatabaseExecutor,
  artifactId: string,
): Promise<StoredArtifactDeletionState | undefined> {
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
        'live_type',
      ),
      'artifact.created_at as artifact_created_at',
      'artifact.updated_at as artifact_updated_at',
      'artifact.retention_mode as artifact_retention_mode',
      'artifact.auto_trash_at as artifact_auto_trash_at',
      'artifact.deleted_at as artifact_deleted_at',
      'artifact.recoverable_until as artifact_recoverable_until',
      'artifact.deletion_reason as artifact_deletion_reason',
    ])
    .where('artifact.artifact_id', '=', artifactId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const value = row as ArtifactDeletionRow;
  return {
    artifact: storedArtifact(value),
    deletedAt: value.artifact_deleted_at?.toISOString() ?? null,
    recoverableUntil: value.artifact_recoverable_until?.toISOString() ?? null,
    deletionReason: value.artifact_deletion_reason,
  };
}

function parseStoredRecoveryArtifact(value: unknown): StoredArtifact {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Stored artifact recovery result is invalid.');
  }
  const artifact = value as Partial<StoredArtifact>;
  if (
    typeof artifact.installationId !== 'string' ||
    typeof artifact.workspaceId !== 'string' ||
    typeof artifact.artifactId !== 'string' ||
    (artifact.kind !== 'file' && artifact.kind !== 'folder' && artifact.kind !== 'live') ||
    typeof artifact.name !== 'string' ||
    typeof artifact.createdAt !== 'string' ||
    typeof artifact.updatedAt !== 'string' ||
    (artifact.retentionMode !== 'automatic' && artifact.retentionMode !== 'keep') ||
    (artifact.autoTrashAt !== null && typeof artifact.autoTrashAt !== 'string') ||
    typeof artifact.latestRevision !== 'object' ||
    artifact.latestRevision === null
  ) {
    throw new Error('Stored artifact recovery result is invalid.');
  }
  const { liveBoundary: _, ...stored } = artifact as StoredArtifact & { liveBoundary?: unknown };
  return structuredClone(stored);
}

function parseRecoveryBoundary(
  value: unknown,
  artifact: StoredArtifact,
): LiveGroupBoundary | undefined {
  const boundary = (value as { liveBoundary?: Partial<LiveGroupBoundary> }).liveBoundary;
  if (boundary === undefined) return undefined;
  if (
    artifact.kind !== 'live' ||
    boundary === null ||
    typeof boundary.epoch !== 'number' ||
    !Number.isSafeInteger(boundary.epoch) ||
    boundary.epoch < 1 ||
    typeof boundary.throughSequence !== 'number' ||
    !Number.isSafeInteger(boundary.throughSequence) ||
    boundary.throughSequence < 0
  ) {
    throw new Error('Stored live recovery boundary is invalid.');
  }
  return {
    artifactId: artifact.artifactId,
    epoch: boundary.epoch,
    throughSequence: boundary.throughSequence,
  };
}

async function findRecoveryIdempotency(
  database: DatabaseExecutor,
  namespace: ArtifactRecoveryIdempotencyNamespace,
): Promise<StoredRecoveryIdempotency | undefined> {
  const row = await database
    .selectFrom('shelf_artifact_recovery_idempotency')
    .select(['fingerprint', 'artifact_id', 'result'])
    .where('installation_id', '=', namespace.installationId)
    .where('workspace_id', '=', namespace.workspaceId)
    .where('actor_id', '=', namespace.actorId)
    .where('operation', '=', namespace.operation)
    .where('client_key', '=', namespace.key)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const artifact = parseStoredRecoveryArtifact(row.result);
  if (
    artifact.installationId !== namespace.installationId ||
    artifact.workspaceId !== namespace.workspaceId ||
    artifact.artifactId !== row.artifact_id
  ) {
    throw new Error('Stored artifact recovery idempotency scope is invalid.');
  }
  const liveBoundary = parseRecoveryBoundary(row.result, artifact);
  return {
    fingerprint: row.fingerprint,
    artifact,
    ...(liveBoundary === undefined ? {} : { liveBoundary }),
  };
}

function storedProvenance(row: RevisionRow): StoredRevision['provenance'] {
  if (
    row.provenance_classification === 'direct-publish' &&
    row.operation === 'file.publish' &&
    row.source_revision_id === null
  ) {
    return {
      classification: 'direct-publish',
      observed: { actorId: row.actor_id, operation: 'file.publish' },
    };
  }
  if (
    row.provenance_classification === 'restore' &&
    row.operation === 'revision.restore' &&
    row.source_revision_id !== null
  ) {
    return {
      classification: 'restore',
      observed: { actorId: row.actor_id, operation: 'revision.restore' },
      source: { revisionId: row.source_revision_id },
    };
  }
  throw new Error('Stored revision provenance is invalid.');
}

function storedRevision(row: RevisionRow): StoredRevision {
  if (row.kind !== 'file') throw new Error('Folder revision requires the folder repository seam.');
  const common = {
    apiVersion: 'v1' as const,
    installationId: row.installation_id,
    workspaceId: row.workspace_id,
    artifactId: row.artifact_id,
    revisionId: row.revision_id,
    content: {
      contentId: row.content_id,
      contentHash: row.content_hash,
      byteCount: parseByteCount(row.byte_count),
    },
    originalFileName: row.original_file_name,
    mediaType: row.media_type,
    publisherMetadata: parsePublisherMetadata(row.publisher_metadata),
  };
  const provenance = storedProvenance(row);
  if (provenance.classification === 'direct-publish') {
    return {
      ...common,
      provenance,
    };
  }
  return { ...common, provenance };
}

function storedFolderPublish(row: RevisionRow): StoredFolderPublish {
  const revision = storedFolderRevision(row);
  if (!isStoredFolderPublish(revision)) {
    throw new Error('Stored folder publish provenance is invalid.');
  }
  return revision;
}

function storedFolderRevision(row: RevisionRow): StoredFolderRevision {
  const provenance = storedProvenance(row);
  if (row.kind !== 'folder' && row.kind !== 'live') {
    throw new Error('Stored folder revision kind is invalid.');
  }
  const common = {
    apiVersion: 'v1' as const,
    kind: 'folder' as const,
    ...(row.kind === 'live' ? { liveSnapshot: true as const } : {}),
    installationId: row.installation_id,
    workspaceId: row.workspace_id,
    artifactId: row.artifact_id,
    revisionId: row.revision_id,
    manifest: {
      contentId: row.content_id,
      contentHash: row.content_hash,
      byteCount: parseByteCount(row.byte_count),
    },
    rootName: row.original_file_name,
    totalByteCount: parseNonNegativeByteCount(row.total_byte_count),
    fileCount: row.file_count,
    publisherMetadata: parsePublisherMetadata(row.publisher_metadata),
  };
  return provenance.classification === 'direct-publish'
    ? { ...common, provenance }
    : { ...common, provenance };
}

function isStoredFolderPublish(revision: StoredFolderRevision): revision is StoredFolderPublish {
  return revision.provenance.classification === 'direct-publish';
}

function isStoredFolderRestore(revision: StoredFolderRevision): revision is StoredFolderRestore {
  return revision.provenance.classification === 'restore';
}

function storedFolderEntry(row: {
  path: string;
  kind: 'directory' | 'file';
  media_type: string | null;
  content_id: string | null;
  content_hash: string | null;
  byte_count: string | null;
}): StoredFolderEntry {
  if (row.kind === 'directory') return { path: row.path, kind: 'directory' };
  if (
    row.media_type === null ||
    row.content_id === null ||
    row.content_hash === null ||
    row.byte_count === null
  ) {
    throw new Error('Stored folder file entry is invalid.');
  }
  return {
    path: row.path,
    kind: 'file',
    mediaType: row.media_type,
    content: {
      contentId: row.content_id,
      contentHash: row.content_hash,
      byteCount: parseNonNegativeByteCount(row.byte_count),
    },
  };
}

function isStoredPublish(revision: StoredRevision): revision is StoredPublish {
  return revision.provenance.classification === 'direct-publish';
}

function isStoredRestore(revision: StoredRevision): revision is StoredRestore {
  return revision.provenance.classification === 'restore';
}

function storedPublish(row: RevisionRow): StoredPublish {
  const revision = storedRevision(row);
  if (!isStoredPublish(revision)) {
    throw new Error('Stored publish provenance is invalid.');
  }
  return revision;
}

async function findRevision(
  database: DatabaseExecutor,
  revisionId: string,
): Promise<StoredRevision | undefined> {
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
  return row === undefined ? undefined : storedRevision(row);
}

async function findIdempotency(
  database: DatabaseExecutor,
  namespace: IdempotencyNamespace,
): Promise<IdempotencyRecord | undefined> {
  const row = await database
    .selectFrom('shelf_idempotency as idempotency')
    .innerJoin('shelf_revisions as revision', 'revision.revision_id', 'idempotency.revision_id')
    .selectAll('revision')
    .select('idempotency.fingerprint')
    .where('idempotency.installation_id', '=', namespace.installationId)
    .where('idempotency.workspace_id', '=', namespace.workspaceId)
    .where('idempotency.actor_id', '=', namespace.actorId)
    .where('idempotency.operation', '=', namespace.operation)
    .where('idempotency.client_key', '=', namespace.key)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { fingerprint, ...revision } = row;
  return {
    fingerprint,
    ...(revision.kind === 'file' ? { result: storedPublish(revision) } : {}),
  };
}

async function findRestoreIdempotency(
  database: DatabaseExecutor,
  namespace: RestoreIdempotencyNamespace,
): Promise<RestoreIdempotencyRecord | undefined> {
  const row = await database
    .selectFrom('shelf_idempotency as idempotency')
    .innerJoin('shelf_revisions as revision', 'revision.revision_id', 'idempotency.revision_id')
    .selectAll('revision')
    .select('idempotency.fingerprint')
    .where('idempotency.installation_id', '=', namespace.installationId)
    .where('idempotency.workspace_id', '=', namespace.workspaceId)
    .where('idempotency.actor_id', '=', namespace.actorId)
    .where('idempotency.operation', '=', namespace.operation)
    .where('idempotency.client_key', '=', namespace.key)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { fingerprint, ...revisionRow } = row;
  const revision =
    revisionRow.kind === 'folder' ? storedFolderRevision(revisionRow) : storedRevision(revisionRow);
  if (
    (revision.kind === 'folder' && !isStoredFolderRestore(revision)) ||
    (revision.kind !== 'folder' && !isStoredRestore(revision))
  ) {
    throw new Error('Stored restore idempotency provenance is invalid.');
  }
  return {
    fingerprint,
    result: revision,
    revisionNumber: parseRevisionNumber(revisionRow.revision_number),
  };
}

async function findFolderIdempotency(
  database: DatabaseExecutor,
  namespace: IdempotencyNamespace,
): Promise<FolderIdempotencyRecord | undefined> {
  const row = await database
    .selectFrom('shelf_idempotency as idempotency')
    .innerJoin('shelf_revisions as revision', 'revision.revision_id', 'idempotency.revision_id')
    .selectAll('revision')
    .select('idempotency.fingerprint')
    .where('idempotency.installation_id', '=', namespace.installationId)
    .where('idempotency.workspace_id', '=', namespace.workspaceId)
    .where('idempotency.actor_id', '=', namespace.actorId)
    .where('idempotency.operation', '=', namespace.operation)
    .where('idempotency.client_key', '=', namespace.key)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { fingerprint, ...revision } = row;
  return {
    fingerprint,
    ...(revision.kind === 'folder' && revision.provenance_classification === 'direct-publish'
      ? { result: storedFolderPublish(revision) }
      : {}),
  };
}

/** Holds off workspace deletion until the caller commits. A missing row is not a deletion. */
async function lockUndeletedWorkspace(
  transaction: Transaction<ShelfPostgresSchema>,
  scope: { installationId: string; workspaceId: string },
): Promise<boolean> {
  const workspace = await transaction
    .selectFrom('shelf_workspaces')
    .select('deleted_at')
    .where('installation_id', '=', scope.installationId)
    .where('workspace_id', '=', scope.workspaceId)
    .forShare()
    .executeTakeFirst();
  return workspace === undefined || workspace.deleted_at === null;
}

async function commitNewPublish(
  transaction: Transaction<ShelfPostgresSchema>,
  input: CommitPublishInput,
): Promise<CommitPublishOutcome> {
  const claim = await transaction
    .insertInto('shelf_idempotency')
    .values({
      installation_id: input.namespace.installationId,
      workspace_id: input.namespace.workspaceId,
      actor_id: input.namespace.actorId,
      operation: input.namespace.operation,
      client_key: input.namespace.key,
      fingerprint: input.fingerprint,
      revision_id: input.result.revisionId,
      created_at: sql`transaction_timestamp()`,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
        .doNothing(),
    )
    .returning('revision_id')
    .executeTakeFirst();

  if (claim === undefined) {
    const existing = await findIdempotency(transaction, input.namespace);
    if (existing === undefined) throw new Error('Idempotency conflict resolved without a record.');
    return existing.fingerprint === input.fingerprint && existing.result !== undefined
      ? { status: 'replayed', result: existing.result }
      : { status: 'conflict' };
  }

  if (!(await lockUndeletedWorkspace(transaction, input.namespace))) {
    throw new AuthorizationDeniedError();
  }

  await transaction
    .insertInto('shelf_artifacts')
    .values({
      artifact_id: input.result.artifactId,
      installation_id: input.result.installationId,
      workspace_id: input.result.workspaceId,
      name: initialArtifactNameFromFileName(input.result.originalFileName),
      kind: 'file',
      latest_revision_id: null,
      created_at: sql`transaction_timestamp()`,
      updated_at: sql`transaction_timestamp()`,
      deleted_at: null,
      recoverable_until: null,
      deleted_by_actor_id: null,
      deleted_share_count: null,
      retention_mode: 'automatic',
      auto_trash_at: sql`transaction_timestamp() + interval '30 days'`,
      deletion_reason: null,
    })
    .onConflict((conflict) => conflict.column('artifact_id').doNothing())
    .execute();

  const artifact = await transaction
    .selectFrom('shelf_artifacts')
    .select(['installation_id', 'workspace_id', 'kind', 'deleted_at'])
    .where('artifact_id', '=', input.result.artifactId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (
    artifact.installation_id !== input.result.installationId ||
    artifact.workspace_id !== input.result.workspaceId ||
    artifact.kind !== 'file' ||
    artifact.deleted_at !== null
  ) {
    throw new Error('Artifact identity belongs to another workspace.');
  }

  const ordinal = await transaction
    .selectFrom('shelf_revisions')
    .select(sql<string>`coalesce(max(revision_number), 0) + 1`.as('next_revision_number'))
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();

  await transaction
    .insertInto('shelf_revisions')
    .values({
      revision_id: input.result.revisionId,
      installation_id: input.result.installationId,
      workspace_id: input.result.workspaceId,
      artifact_id: input.result.artifactId,
      kind: 'file',
      revision_number: ordinal.next_revision_number,
      content_id: input.result.content.contentId,
      content_hash: input.result.content.contentHash,
      byte_count: String(input.result.content.byteCount),
      total_byte_count: String(input.result.content.byteCount),
      file_count: 1,
      original_file_name: input.result.originalFileName,
      media_type: input.result.mediaType,
      provenance_classification: input.result.provenance.classification,
      actor_id: input.result.provenance.observed.actorId,
      operation: input.result.provenance.observed.operation,
      publisher_metadata: input.result.publisherMetadata,
      source_revision_id: null,
      created_at: sql`transaction_timestamp()`,
    })
    .execute();

  await transaction
    .updateTable('shelf_artifacts')
    .set({
      latest_revision_id: input.result.revisionId,
      updated_at: sql`transaction_timestamp()`,
      auto_trash_at: sql`
        case
          when retention_mode = 'keep' then null
          when exists (
            select 1 from shelf_shares
            where shelf_shares.artifact_id = shelf_artifacts.artifact_id
              and retention_role = 'custom'
              and revoked_at is null
              and expires_at is null
              and (max_sessions is null or sessions_used < max_sessions)
          ) then null
          else greatest(
            transaction_timestamp() + interval '30 days',
            coalesce((
              select max(expires_at + interval '30 days')
              from shelf_shares
              where shelf_shares.artifact_id = shelf_artifacts.artifact_id
                and retention_role = 'custom'
                and revoked_at is null
                and expires_at > transaction_timestamp()
                and (max_sessions is null or sessions_used < max_sessions)
            ), transaction_timestamp() + interval '30 days')
          )
        end
      `,
    })
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();

  return { status: 'committed', result: input.result };
}

async function commitNewRestore(
  transaction: Transaction<ShelfPostgresSchema>,
  input: CommitRestoreInput,
): Promise<CommitRestoreOutcome> {
  const claim = await transaction
    .insertInto('shelf_idempotency')
    .values({
      installation_id: input.namespace.installationId,
      workspace_id: input.namespace.workspaceId,
      actor_id: input.namespace.actorId,
      operation: input.namespace.operation,
      client_key: input.namespace.key,
      fingerprint: input.fingerprint,
      revision_id: input.result.revisionId,
      created_at: sql`transaction_timestamp()`,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
        .doNothing(),
    )
    .returning('revision_id')
    .executeTakeFirst();
  if (claim === undefined) {
    const existing = await findRestoreIdempotency(transaction, input.namespace);
    if (existing === undefined) throw new Error('Idempotency conflict resolved without a record.');
    return existing.fingerprint === input.fingerprint
      ? { status: 'replayed', result: existing.result, revisionNumber: existing.revisionNumber }
      : { status: 'conflict' };
  }

  const artifact = await transaction
    .selectFrom('shelf_artifacts')
    .select(['installation_id', 'workspace_id', 'kind', 'deleted_at'])
    .where('artifact_id', '=', input.result.artifactId)
    .forUpdate()
    .executeTakeFirst();
  if (
    artifact === undefined ||
    artifact.installation_id !== input.result.installationId ||
    artifact.workspace_id !== input.result.workspaceId ||
    artifact.kind !== (input.result.kind === 'folder' ? 'folder' : 'file') ||
    artifact.deleted_at !== null
  ) {
    throw new Error('Restore artifact identity is invalid.');
  }

  const source = await transaction
    .selectFrom('shelf_revisions')
    .selectAll()
    .where('installation_id', '=', input.result.installationId)
    .where('workspace_id', '=', input.result.workspaceId)
    .where('artifact_id', '=', input.result.artifactId)
    .where('revision_id', '=', input.result.provenance.source.revisionId)
    .executeTakeFirst();
  if (
    source === undefined ||
    source.kind !== (input.result.kind === 'folder' ? 'folder' : 'file')
  ) {
    throw new Error('Restore source revision is invalid.');
  }

  const ordinal = await transaction
    .selectFrom('shelf_revisions')
    .select(sql<string>`coalesce(max(revision_number), 0) + 1`.as('next_revision_number'))
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();

  const inserted = await transaction
    .insertInto('shelf_revisions')
    .values({
      revision_id: input.result.revisionId,
      installation_id: input.result.installationId,
      workspace_id: input.result.workspaceId,
      artifact_id: input.result.artifactId,
      kind: source.kind,
      revision_number: ordinal.next_revision_number,
      content_id: source.content_id,
      content_hash: source.content_hash,
      byte_count: source.byte_count,
      total_byte_count: source.total_byte_count,
      file_count: source.file_count,
      original_file_name: source.original_file_name,
      media_type: source.media_type,
      provenance_classification: 'restore',
      actor_id: input.result.provenance.observed.actorId,
      operation: 'revision.restore',
      publisher_metadata: source.publisher_metadata,
      source_revision_id: source.revision_id,
      created_at: sql`transaction_timestamp()`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  if (inserted.kind === 'folder') {
    await transaction
      .insertInto('shelf_revision_entries')
      .columns([
        'installation_id',
        'workspace_id',
        'artifact_id',
        'revision_id',
        'path',
        'kind',
        'media_type',
        'content_id',
        'content_hash',
        'byte_count',
      ])
      .expression(
        transaction
          .selectFrom('shelf_revision_entries')
          .select([
            'installation_id',
            'workspace_id',
            'artifact_id',
            sql<string>`${inserted.revision_id}`.as('revision_id'),
            'path',
            'kind',
            'media_type',
            'content_id',
            'content_hash',
            'byte_count',
          ])
          .where('revision_id', '=', source.revision_id),
      )
      .execute();
  }

  await transaction
    .updateTable('shelf_artifacts')
    .set({
      latest_revision_id: inserted.revision_id,
      updated_at: sql`transaction_timestamp()`,
      auto_trash_at: sql`
        case
          when retention_mode = 'keep' then null
          when exists (
            select 1 from shelf_shares
            where shelf_shares.artifact_id = shelf_artifacts.artifact_id
              and retention_role = 'custom'
              and revoked_at is null
              and expires_at is null
              and (max_sessions is null or sessions_used < max_sessions)
          ) then null
          else greatest(
            transaction_timestamp() + interval '30 days',
            coalesce((
              select max(expires_at + interval '30 days')
              from shelf_shares
              where shelf_shares.artifact_id = shelf_artifacts.artifact_id
                and retention_role = 'custom'
                and revoked_at is null
                and expires_at > transaction_timestamp()
                and (max_sessions is null or sessions_used < max_sessions)
            ), transaction_timestamp() + interval '30 days')
          )
        end
      `,
    })
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();

  const result =
    inserted.kind === 'folder' ? storedFolderRevision(inserted) : storedRevision(inserted);
  if (
    (result.kind === 'folder' && !isStoredFolderRestore(result)) ||
    (result.kind !== 'folder' && !isStoredRestore(result))
  ) {
    throw new Error('Committed restore provenance is invalid.');
  }
  return {
    status: 'committed',
    result,
    revisionNumber: parseRevisionNumber(inserted.revision_number),
  };
}

async function commitNewFolderPublish(
  transaction: Transaction<ShelfPostgresSchema>,
  input: CommitFolderPublishInput,
): Promise<CommitFolderPublishOutcome> {
  const claim = await transaction
    .insertInto('shelf_idempotency')
    .values({
      installation_id: input.namespace.installationId,
      workspace_id: input.namespace.workspaceId,
      actor_id: input.namespace.actorId,
      operation: input.namespace.operation,
      client_key: input.namespace.key,
      fingerprint: input.fingerprint,
      revision_id: input.result.revisionId,
      created_at: sql`transaction_timestamp()`,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
        .doNothing(),
    )
    .returning('revision_id')
    .executeTakeFirst();
  if (claim === undefined) {
    const existing = await findFolderIdempotency(transaction, input.namespace);
    if (existing === undefined) throw new Error('Idempotency conflict resolved without a record.');
    return existing.fingerprint === input.fingerprint && existing.result !== undefined
      ? { status: 'replayed', result: existing.result }
      : { status: 'conflict' };
  }

  if (!(await lockUndeletedWorkspace(transaction, input.namespace))) {
    throw new AuthorizationDeniedError();
  }

  await transaction
    .insertInto('shelf_artifacts')
    .values({
      artifact_id: input.result.artifactId,
      installation_id: input.result.installationId,
      workspace_id: input.result.workspaceId,
      name: initialArtifactNameFromFileName(input.result.rootName),
      kind: 'folder',
      latest_revision_id: null,
      created_at: sql`transaction_timestamp()`,
      updated_at: sql`transaction_timestamp()`,
      deleted_at: null,
      recoverable_until: null,
      deleted_by_actor_id: null,
      deleted_share_count: null,
      retention_mode: 'automatic',
      auto_trash_at: sql`transaction_timestamp() + interval '30 days'`,
      deletion_reason: null,
    })
    .onConflict((conflict) => conflict.column('artifact_id').doNothing())
    .execute();
  const artifact = await transaction
    .selectFrom('shelf_artifacts')
    .select(['installation_id', 'workspace_id', 'kind', 'deleted_at'])
    .where('artifact_id', '=', input.result.artifactId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (
    artifact.installation_id !== input.result.installationId ||
    artifact.workspace_id !== input.result.workspaceId ||
    artifact.kind !== 'folder' ||
    artifact.deleted_at !== null
  ) {
    throw new Error('Folder artifact identity is invalid.');
  }
  const ordinal = await transaction
    .selectFrom('shelf_revisions')
    .select(sql<string>`coalesce(max(revision_number), 0) + 1`.as('next_revision_number'))
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();
  await transaction
    .insertInto('shelf_revisions')
    .values({
      revision_id: input.result.revisionId,
      installation_id: input.result.installationId,
      workspace_id: input.result.workspaceId,
      artifact_id: input.result.artifactId,
      kind: 'folder',
      revision_number: ordinal.next_revision_number,
      content_id: input.result.manifest.contentId,
      content_hash: input.result.manifest.contentHash,
      byte_count: String(input.result.manifest.byteCount),
      total_byte_count: String(input.result.totalByteCount),
      file_count: input.result.fileCount,
      original_file_name: input.result.rootName,
      media_type: 'application/vnd.shelf.folder-manifest+json',
      provenance_classification: 'direct-publish',
      actor_id: input.result.provenance.observed.actorId,
      operation: 'file.publish',
      publisher_metadata: input.result.publisherMetadata,
      source_revision_id: null,
      created_at: sql`transaction_timestamp()`,
    })
    .execute();
  if (input.entries.length > 0) {
    await transaction
      .insertInto('shelf_revision_entries')
      .values(
        input.entries.map((entry) => ({
          installation_id: input.result.installationId,
          workspace_id: input.result.workspaceId,
          artifact_id: input.result.artifactId,
          revision_id: input.result.revisionId,
          path: entry.path,
          kind: entry.kind,
          media_type: entry.kind === 'file' ? entry.mediaType : null,
          content_id: entry.kind === 'file' ? entry.content.contentId : null,
          content_hash: entry.kind === 'file' ? entry.content.contentHash : null,
          byte_count: entry.kind === 'file' ? String(entry.content.byteCount) : null,
        })),
      )
      .execute();
  }
  await transaction
    .updateTable('shelf_artifacts')
    .set({
      latest_revision_id: input.result.revisionId,
      updated_at: sql`transaction_timestamp()`,
      auto_trash_at: sql`
        case
          when retention_mode = 'keep' then null
          when exists (
            select 1 from shelf_shares
            where shelf_shares.artifact_id = shelf_artifacts.artifact_id
              and retention_role = 'custom'
              and revoked_at is null
              and expires_at is null
              and (max_sessions is null or sessions_used < max_sessions)
          ) then null
          else greatest(
            transaction_timestamp() + interval '30 days',
            coalesce((
              select max(expires_at + interval '30 days')
              from shelf_shares
              where shelf_shares.artifact_id = shelf_artifacts.artifact_id
                and retention_role = 'custom'
                and revoked_at is null
                and expires_at > transaction_timestamp()
                and (max_sessions is null or sessions_used < max_sessions)
            ), transaction_timestamp() + interval '30 days')
          )
        end
      `,
    })
    .where('artifact_id', '=', input.result.artifactId)
    .executeTakeFirstOrThrow();
  return { status: 'committed', result: input.result };
}

export class PostgresRevisionRepository
  implements
    RevisionRepository,
    ArtifactCatalogRepository,
    ArtifactLifecycleRepository,
    ArtifactRetentionRepository,
    ArtifactDeletionRepository,
    FolderRevisionRepository,
    RevisionComparisonRepository
{
  readonly #database: ShelfPostgresDatabase;

  constructor(database: ShelfPostgresDatabase) {
    this.#database = database;
  }

  findIdempotency(namespace: IdempotencyNamespace): Promise<IdempotencyRecord | undefined> {
    return findIdempotency(this.#database, namespace);
  }

  findFolderIdempotency(
    namespace: IdempotencyNamespace,
  ): Promise<FolderIdempotencyRecord | undefined> {
    return findFolderIdempotency(this.#database, namespace);
  }

  commitFolderPublish(input: CommitFolderPublishInput): Promise<CommitFolderPublishOutcome> {
    return this.#database
      .transaction()
      .execute((transaction) => commitNewFolderPublish(transaction, input));
  }

  async findFolderRevision(
    revisionId: string,
  ): Promise<(StoredFolderRevision & { revisionNumber?: number }) | undefined> {
    const row = await this.#database
      .selectFrom('shelf_revisions as revision')
      .innerJoin('shelf_artifacts as artifact', (join) =>
        join
          .onRef('artifact.installation_id', '=', 'revision.installation_id')
          .onRef('artifact.workspace_id', '=', 'revision.workspace_id')
          .onRef('artifact.artifact_id', '=', 'revision.artifact_id'),
      )
      .selectAll('revision')
      .where('revision.revision_id', '=', revisionId)
      .where('revision.kind', 'in', ['folder', 'live'])
      .where('artifact.deleted_at', 'is', null)
      .executeTakeFirst();
    return row === undefined
      ? undefined
      : {
          ...storedFolderRevision(row),
          ...(row.kind === 'live'
            ? { revisionNumber: parseRevisionNumber(row.revision_number) }
            : {}),
        };
  }

  async findFolderEntry(request: {
    installationId: string;
    revisionId: string;
    path: string;
  }): Promise<StoredFolderEntry | undefined> {
    const row = await this.#database
      .selectFrom('shelf_revision_entries as entry')
      .innerJoin('shelf_artifacts as artifact', (join) =>
        join
          .onRef('artifact.installation_id', '=', 'entry.installation_id')
          .onRef('artifact.workspace_id', '=', 'entry.workspace_id')
          .onRef('artifact.artifact_id', '=', 'entry.artifact_id'),
      )
      .selectAll('entry')
      .where('entry.installation_id', '=', request.installationId)
      .where('entry.revision_id', '=', request.revisionId)
      .where('entry.path', '=', request.path)
      .where('artifact.deleted_at', 'is', null)
      .executeTakeFirst();
    return row === undefined ? undefined : storedFolderEntry(row);
  }

  async findComparableRevision(revisionId: string) {
    const row = await this.#database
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
    if (row === undefined) return undefined;
    return row.kind === 'folder' || row.kind === 'live'
      ? storedFolderRevision(row)
      : { ...storedRevision(row), kind: 'file' as const };
  }

  async listFolderEntries(request: {
    installationId: string;
    revisionId: string;
    limit: number;
    afterPath?: string;
  }) {
    let query = this.#database
      .selectFrom('shelf_revision_entries as entry')
      .innerJoin('shelf_artifacts as artifact', (join) =>
        join
          .onRef('artifact.installation_id', '=', 'entry.installation_id')
          .onRef('artifact.workspace_id', '=', 'entry.workspace_id')
          .onRef('artifact.artifact_id', '=', 'entry.artifact_id'),
      )
      .selectAll('entry')
      .where('entry.installation_id', '=', request.installationId)
      .where('entry.revision_id', '=', request.revisionId)
      .where('artifact.deleted_at', 'is', null);
    if (request.afterPath !== undefined) query = query.where('entry.path', '>', request.afterPath);
    const rows = await query
      .orderBy('entry.path')
      .limit(request.limit + 1)
      .execute();
    const hasMore = rows.length > request.limit;
    const items = rows.slice(0, request.limit).map(storedFolderEntry);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined ? { nextPath: last.path } : {}),
    };
  }

  async findArtifactIdentity(artifactId: string) {
    const artifact = await this.#database
      .selectFrom('shelf_artifacts')
      .select(['artifact_id', 'installation_id', 'workspace_id', 'kind'])
      .where('artifact_id', '=', artifactId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return artifact === undefined
      ? undefined
      : {
          artifactId: artifact.artifact_id,
          installationId: artifact.installation_id,
          workspaceId: artifact.workspace_id,
          kind: artifact.kind,
        };
  }

  async findArtifact(artifactId: string): Promise<StoredArtifact | undefined> {
    const row = await this.#database
      .selectFrom('shelf_artifacts as artifact')
      .innerJoin('shelf_revisions as revision', (join) =>
        join
          .onRef('revision.revision_id', '=', 'artifact.latest_revision_id')
          .onRef('revision.installation_id', '=', 'artifact.installation_id')
          .onRef('revision.workspace_id', '=', 'artifact.workspace_id'),
      )
      .selectAll('revision')
      .select([
        'artifact.name as artifact_name',
        'artifact.kind as artifact_kind',
        sql<NonNullable<
          StoredArtifact['liveType']
        > | null>`(select live_type from shelf_live_artifacts where artifact_id = artifact.artifact_id)`.as(
          'live_type',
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

  async listArtifacts(request: Parameters<ArtifactCatalogRepository['listArtifacts']>[0]) {
    const sortColumn =
      request.sort === 'created'
        ? ('artifact.created_at' as const)
        : ('artifact.updated_at' as const);
    let query = this.#database
      .selectFrom('shelf_artifacts as artifact')
      .innerJoin('shelf_revisions as revision', (join) =>
        join
          .onRef('revision.revision_id', '=', 'artifact.latest_revision_id')
          .onRef('revision.installation_id', '=', 'artifact.installation_id')
          .onRef('revision.workspace_id', '=', 'artifact.workspace_id'),
      )
      .selectAll('revision')
      .select([
        'artifact.name as artifact_name',
        'artifact.kind as artifact_kind',
        sql<NonNullable<
          StoredArtifact['liveType']
        > | null>`(select live_type from shelf_live_artifacts where artifact_id = artifact.artifact_id)`.as(
          'live_type',
        ),
        'artifact.created_at as artifact_created_at',
        'artifact.updated_at as artifact_updated_at',
        'artifact.retention_mode as artifact_retention_mode',
        'artifact.auto_trash_at as artifact_auto_trash_at',
        sql<string>`to_char(${sql.ref(sortColumn)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'cursor_timestamp',
        ),
      ])
      .where('artifact.installation_id', '=', request.installationId)
      .where('artifact.workspace_id', '=', request.workspaceId);
    query = query.where('artifact.deleted_at', 'is', null);
    if (request.kind !== undefined)
      query = query.where('artifact.kind', request.kind === 'live' ? '=' : '!=', 'live');
    const liveType = request.liveType;
    if (liveType !== undefined)
      query = query.where(sql<boolean>`exists (
        select 1 from shelf_live_artifacts
        where artifact_id = artifact.artifact_id and live_type = ${liveType}
      )`);
    if (request.search !== undefined) {
      const escaped = request.search.replace(/[\\%_]/gu, '\\$&');
      const pattern = `%${escaped}%`;
      query = query.where((expressions) =>
        expressions.or([
          expressions('artifact.artifact_id', 'ilike', pattern),
          expressions('artifact.name', 'ilike', pattern),
          expressions('revision.original_file_name', 'ilike', pattern),
          sql<boolean>`revision.publisher_metadata ->> 'title' ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`revision.publisher_metadata ->> 'description' ILIKE ${pattern} ESCAPE '\\'`,
        ]),
      );
    }
    if (request.after !== undefined) {
      const after = request.after;
      // A JavaScript Date would drop the microseconds that PostgreSQL sorts by.
      const timestamp = sql<Date>`${after.timestamp}::timestamptz`;
      query = query.where((expressions) =>
        expressions.or([
          expressions(sortColumn, request.order === 'asc' ? '>' : '<', timestamp),
          expressions.and([
            expressions(sortColumn, '=', timestamp),
            expressions('artifact.artifact_id', '>', after.artifactId),
          ]),
        ]),
      );
    }
    const rows = await query
      .orderBy(sortColumn, request.order)
      .orderBy('artifact.artifact_id', 'asc')
      .limit(request.limit + 1)
      .execute();
    const hasMore = rows.length > request.limit;
    const items = rows.slice(0, request.limit).map(storedArtifact);
    const last = rows[items.length - 1];
    return {
      items,
      ...(hasMore && last !== undefined
        ? {
            next: {
              timestamp: last.cursor_timestamp,
              artifactId: last.artifact_id,
            },
          }
        : {}),
    };
  }

  async setArtifactRetention(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    mode: 'automatic' | 'keep';
    changedAt: string;
  }): Promise<StoredArtifact | undefined> {
    const changedAt = new Date(request.changedAt);
    const updated = await this.#database
      .updateTable('shelf_artifacts')
      .set({
        retention_mode: request.mode,
        auto_trash_at: request.mode === 'keep' ? null : autoTrashDeadline(changedAt),
        updated_at: changedAt,
      })
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('artifact_id', '=', request.artifactId)
      .where('deleted_at', 'is', null)
      .returning('artifact_id')
      .executeTakeFirst();
    return updated === undefined ? undefined : this.findArtifact(updated.artifact_id);
  }

  async findTrashedArtifact(artifactId: string): Promise<StoredTrashedArtifact | undefined> {
    const state = await findArtifactDeletionState(this.#database, artifactId);
    if (
      state === undefined ||
      state.deletedAt === null ||
      state.recoverableUntil === null ||
      state.deletionReason === null
    ) {
      return undefined;
    }
    return {
      artifact: state.artifact,
      deletedAt: state.deletedAt,
      purgeAt: state.recoverableUntil,
      reason: state.deletionReason,
    };
  }

  async listTrashedArtifacts(request: {
    installationId: string;
    workspaceId: string;
    limit: number;
    search?: string;
    after?: { deletedAt: string; artifactId: string };
  }) {
    let query = this.#database
      .selectFrom('shelf_artifacts as artifact')
      .innerJoin('shelf_revisions as revision', (join) =>
        join
          .onRef('revision.revision_id', '=', 'artifact.latest_revision_id')
          .onRef('revision.installation_id', '=', 'artifact.installation_id')
          .onRef('revision.workspace_id', '=', 'artifact.workspace_id'),
      )
      .selectAll('revision')
      .select([
        'artifact.name as artifact_name',
        'artifact.kind as artifact_kind',
        sql<NonNullable<
          StoredArtifact['liveType']
        > | null>`(select live_type from shelf_live_artifacts where artifact_id = artifact.artifact_id)`.as(
          'live_type',
        ),
        'artifact.created_at as artifact_created_at',
        'artifact.updated_at as artifact_updated_at',
        'artifact.retention_mode as artifact_retention_mode',
        'artifact.auto_trash_at as artifact_auto_trash_at',
        'artifact.deleted_at as artifact_deleted_at',
        'artifact.recoverable_until as artifact_recoverable_until',
        'artifact.deletion_reason as artifact_deletion_reason',
      ])
      .where('artifact.installation_id', '=', request.installationId)
      .where('artifact.workspace_id', '=', request.workspaceId)
      .where('artifact.deleted_at', 'is not', null);
    if (request.search !== undefined) {
      const escaped = request.search.replace(/[\\%_]/gu, '\\$&');
      const pattern = `%${escaped}%`;
      query = query.where((expressions) =>
        expressions.or([
          expressions('artifact.artifact_id', 'ilike', pattern),
          expressions('artifact.name', 'ilike', pattern),
          expressions('revision.original_file_name', 'ilike', pattern),
          sql<boolean>`revision.publisher_metadata ->> 'title' ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`revision.publisher_metadata ->> 'description' ILIKE ${pattern} ESCAPE '\\'`,
        ]),
      );
    }
    if (request.after !== undefined) {
      const deletedAt = new Date(request.after.deletedAt);
      query = query.where((expressions) =>
        expressions.or([
          expressions('artifact.deleted_at', '<', deletedAt),
          expressions.and([
            expressions('artifact.deleted_at', '=', deletedAt),
            expressions('artifact.artifact_id', '>', request.after?.artifactId ?? ''),
          ]),
        ]),
      );
    }
    const rows = await query
      .orderBy('artifact.deleted_at', 'desc')
      .orderBy('artifact.artifact_id', 'asc')
      .limit(request.limit + 1)
      .execute();
    const hasMore = rows.length > request.limit;
    const items = rows.slice(0, request.limit).map((row): StoredTrashedArtifact => {
      const value = row as ArtifactDeletionRow;
      if (
        value.artifact_deleted_at === null ||
        value.artifact_recoverable_until === null ||
        value.artifact_deletion_reason === null
      ) {
        throw new Error('Stored trashed artifact state is invalid.');
      }
      return {
        artifact: storedArtifact(value),
        deletedAt: value.artifact_deleted_at.toISOString(),
        purgeAt: value.artifact_recoverable_until.toISOString(),
        reason: value.artifact_deletion_reason,
      };
    });
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined
        ? { next: { deletedAt: last.deletedAt, artifactId: last.artifact.artifactId } }
        : {}),
    };
  }

  async listArtifactRevisions(request: {
    installationId: string;
    artifactId: string;
    limit: number;
    order: 'newest' | 'oldest';
    cursorRevisionNumber?: number;
  }) {
    let query = this.#database
      .selectFrom('shelf_revisions as revision')
      .innerJoin('shelf_artifacts as artifact', (join) =>
        join
          .onRef('artifact.installation_id', '=', 'revision.installation_id')
          .onRef('artifact.workspace_id', '=', 'revision.workspace_id')
          .onRef('artifact.artifact_id', '=', 'revision.artifact_id'),
      )
      .selectAll('revision')
      .where('revision.installation_id', '=', request.installationId)
      .where('revision.artifact_id', '=', request.artifactId)
      .where('artifact.deleted_at', 'is', null);
    if (request.cursorRevisionNumber !== undefined) {
      query = query.where(
        'revision.revision_number',
        request.order === 'newest' ? '<' : '>',
        String(request.cursorRevisionNumber),
      );
    }
    const rows = await query
      .orderBy('revision.revision_number', request.order === 'newest' ? 'desc' : 'asc')
      .limit(request.limit + 1)
      .execute();
    const hasMore = rows.length > request.limit;
    const items = rows.slice(0, request.limit).map(storedArtifactRevision);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined ? { nextRevisionNumber: last.revisionNumber } : {}),
    };
  }

  commitPublish(input: CommitPublishInput): Promise<CommitPublishOutcome> {
    return this.#database
      .transaction()
      .execute((transaction) => commitNewPublish(transaction, input));
  }

  async renameArtifact(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    name: string;
  }): Promise<StoredArtifact | undefined> {
    const renamed = await this.#database
      .updateTable('shelf_artifacts')
      .set({ name: request.name, updated_at: sql`transaction_timestamp()` })
      .where('installation_id', '=', request.installationId)
      .where('workspace_id', '=', request.workspaceId)
      .where('artifact_id', '=', request.artifactId)
      .where('deleted_at', 'is', null)
      .returning('artifact_id')
      .executeTakeFirst();
    return renamed === undefined ? undefined : this.findArtifact(renamed.artifact_id);
  }

  findRestoreIdempotency(
    namespace: RestoreIdempotencyNamespace,
  ): Promise<RestoreIdempotencyRecord | undefined> {
    return findRestoreIdempotency(this.#database, namespace);
  }

  commitRestore(input: CommitRestoreInput): Promise<CommitRestoreOutcome> {
    return this.#database
      .transaction()
      .execute((transaction) => commitNewRestore(transaction, input));
  }

  findRevision(revisionId: string): Promise<StoredRevision | undefined> {
    return findRevision(this.#database, revisionId);
  }

  findArtifactForDeletion(artifactId: string): Promise<StoredArtifactDeletionState | undefined> {
    return findArtifactDeletionState(this.#database, artifactId);
  }

  deleteArtifact(request: Parameters<ArtifactDeletionRepository['deleteArtifact']>[0]) {
    return this.#database.transaction().execute(async (transaction) => {
      const artifact = await transaction
        .selectFrom('shelf_artifacts')
        .select(['deleted_at', 'recoverable_until', 'deleted_share_count', 'deletion_reason'])
        .where('installation_id', '=', request.installationId)
        .where('workspace_id', '=', request.workspaceId)
        .where('artifact_id', '=', request.artifactId)
        .forUpdate()
        .executeTakeFirst();
      if (artifact === undefined) return { status: 'not-found' as const };
      if (artifact.deleted_at !== null) {
        if (
          artifact.recoverable_until === null ||
          artifact.deleted_share_count === null ||
          artifact.deletion_reason === null
        ) {
          throw new Error('Stored artifact deletion state is invalid.');
        }
        return {
          status: 'already-deleted' as const,
          deletedAt: artifact.deleted_at.toISOString(),
          recoverableUntil: artifact.recoverable_until.toISOString(),
          reason: artifact.deletion_reason,
          revokedShareCount: artifact.deleted_share_count,
        };
      }

      if (request.liveSeal !== undefined) {
        await sealLiveBeforeTrash(transaction, request.artifactId, request.liveSeal);
      }
      const deletedAt = new Date(request.deletedAt);
      const recoverableUntil = new Date(request.recoverableUntil);
      const revoked = await transaction
        .updateTable('shelf_shares')
        .set({ revoked_at: deletedAt, revoked_by_actor_id: request.actorId })
        .where('installation_id', '=', request.installationId)
        .where('workspace_id', '=', request.workspaceId)
        .where('artifact_id', '=', request.artifactId)
        .where('revoked_at', 'is', null)
        .where((expressions) =>
          expressions.or([
            expressions('expires_at', 'is', null),
            expressions('expires_at', '>', deletedAt),
          ]),
        )
        .executeTakeFirst();
      const revokedShareCount = Number(revoked.numUpdatedRows);
      if (!Number.isSafeInteger(revokedShareCount) || revokedShareCount < 0) {
        throw new Error('Revoked share count is outside the supported integer range.');
      }
      await transaction
        .updateTable('shelf_artifacts')
        .set({
          deleted_at: deletedAt,
          recoverable_until: recoverableUntil,
          deleted_by_actor_id: request.actorId,
          deleted_share_count: revokedShareCount,
          deletion_reason: request.reason,
          auto_trash_at: null,
        })
        .where('installation_id', '=', request.installationId)
        .where('workspace_id', '=', request.workspaceId)
        .where('artifact_id', '=', request.artifactId)
        .executeTakeFirstOrThrow();
      return {
        status: 'deleted' as const,
        deletedAt: request.deletedAt,
        recoverableUntil: request.recoverableUntil,
        reason: request.reason,
        revokedShareCount,
      };
    });
  }

  recoverArtifact(request: {
    namespace: ArtifactRecoveryIdempotencyNamespace;
    fingerprint: string;
    artifactId: string;
    recoveredAt: string;
  }) {
    return this.#database.transaction().execute(async (transaction) => {
      const artifact = await transaction
        .selectFrom('shelf_artifacts')
        .select(['deleted_at', 'recoverable_until'])
        .where('installation_id', '=', request.namespace.installationId)
        .where('workspace_id', '=', request.namespace.workspaceId)
        .where('artifact_id', '=', request.artifactId)
        .forUpdate()
        .executeTakeFirst();
      if (artifact === undefined) {
        return { status: 'not-found' as const };
      }
      if (!(await lockUndeletedWorkspace(transaction, request.namespace))) {
        return { status: 'not-found' as const };
      }

      const existing = await findRecoveryIdempotency(transaction, request.namespace);
      // A used key replays only while the artifact is active; back in Trash, it recovers again.
      if (
        existing !== undefined &&
        (artifact.deleted_at === null || existing.fingerprint !== request.fingerprint)
      ) {
        return replayRecovery(existing, request.fingerprint);
      }
      if (artifact.deleted_at === null) return { status: 'not-found' as const };
      if (
        artifact.recoverable_until === null ||
        artifact.recoverable_until.getTime() <= Date.parse(request.recoveredAt)
      ) {
        return { status: 'expired' as const };
      }

      const deletionState = await findArtifactDeletionState(transaction, request.artifactId);
      if (deletionState === undefined || deletionState.deletedAt === null) {
        throw new Error('Deleted artifact could not be read for recovery.');
      }
      const recoveredArtifact = {
        ...deletionState.artifact,
        updatedAt: request.recoveredAt,
        retentionMode: 'automatic' as const,
        autoTrashAt: new Date(
          Date.parse(request.recoveredAt) + 7 * 24 * 60 * 60 * 1_000,
        ).toISOString(),
      };
      const live = createPostgresLiveRepositories(transaction);
      const settings =
        recoveredArtifact.kind === 'live' ? await live.getSettings(request.artifactId) : undefined;
      const liveBoundary =
        settings === undefined
          ? undefined
          : {
              artifactId: request.artifactId,
              epoch: settings.epoch,
              throughSequence: await live.lastGroupedSequence(settings),
            };
      const boundary = liveBoundary === undefined ? {} : { liveBoundary };
      const result = { ...recoveredArtifact, ...boundary };
      const claim = await transaction
        .insertInto('shelf_artifact_recovery_idempotency')
        .values({
          installation_id: request.namespace.installationId,
          workspace_id: request.namespace.workspaceId,
          actor_id: request.namespace.actorId,
          operation: request.namespace.operation,
          client_key: request.namespace.key,
          fingerprint: request.fingerprint,
          artifact_id: request.artifactId,
          result,
          created_at: sql`transaction_timestamp()`,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
            .doUpdateSet({ result })
            .where('shelf_artifact_recovery_idempotency.fingerprint', '=', request.fingerprint),
        )
        .returning('artifact_id')
        .executeTakeFirst();
      if (claim === undefined) {
        const concurrent = await findRecoveryIdempotency(transaction, request.namespace);
        if (concurrent === undefined) {
          throw new Error('Artifact recovery idempotency claim disappeared.');
        }
        return replayRecovery(concurrent, request.fingerprint);
      }
      await transaction
        .updateTable('shelf_artifacts')
        .set({
          deleted_at: null,
          recoverable_until: null,
          deleted_by_actor_id: null,
          deleted_share_count: null,
          deletion_reason: null,
          retention_mode: 'automatic',
          auto_trash_at: sql`transaction_timestamp() + interval '7 days'`,
          updated_at: new Date(request.recoveredAt),
        })
        .where('installation_id', '=', request.namespace.installationId)
        .where('workspace_id', '=', request.namespace.workspaceId)
        .where('artifact_id', '=', request.artifactId)
        .executeTakeFirstOrThrow();
      return { status: 'recovered' as const, artifact: recoveredArtifact, ...boundary };
    });
  }

  async trashDueArtifacts(
    now: Date,
    limit: number,
    liveSeal?: LiveArtifactLifecycleHooks['beforeTrash'],
  ): Promise<number> {
    return this.#database.transaction().execute(async (transaction) => {
      const candidates = await transaction
        .selectFrom('shelf_artifacts as artifact')
        .innerJoin('shelf_revisions as revision', (join) =>
          join
            .onRef('revision.installation_id', '=', 'artifact.installation_id')
            .onRef('revision.workspace_id', '=', 'artifact.workspace_id')
            .onRef('revision.revision_id', '=', 'artifact.latest_revision_id'),
        )
        .select([
          'artifact.installation_id',
          'artifact.workspace_id',
          'artifact.artifact_id',
          'artifact.kind',
          'revision.actor_id',
        ])
        .where('artifact.deleted_at', 'is', null)
        .where('artifact.retention_mode', '=', 'automatic')
        .where('artifact.auto_trash_at', '<=', now)
        .orderBy('artifact.auto_trash_at', 'asc')
        .orderBy('artifact.artifact_id', 'asc')
        .limit(limit)
        .forUpdate('artifact')
        .skipLocked()
        .execute();
      let trashed = 0;
      for (const artifact of candidates) {
        const liveCustom = await transaction
          .selectFrom('shelf_shares')
          .select('share_id')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .where('retention_role', '=', 'custom')
          .where('revoked_at', 'is', null)
          .where((expressions) =>
            expressions.or([
              expressions('expires_at', 'is', null),
              expressions('expires_at', '>', now),
            ]),
          )
          .where((expressions) =>
            expressions.or([
              expressions('max_sessions', 'is', null),
              sql<boolean>`sessions_used < max_sessions`,
            ]),
          )
          .limit(1)
          .executeTakeFirst();
        if (liveCustom !== undefined) {
          await transaction
            .updateTable('shelf_artifacts')
            .set({
              auto_trash_at: autoTrashDeadline(now),
            })
            .where('artifact_id', '=', artifact.artifact_id)
            .execute();
          continue;
        }
        if (artifact.kind === 'live' && liveSeal !== undefined) {
          await sealLiveBeforeTrash(transaction, artifact.artifact_id, liveSeal);
        }
        const revoked = await transaction
          .updateTable('shelf_shares')
          .set({ revoked_at: now, revoked_by_actor_id: artifact.actor_id })
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .where('revoked_at', 'is', null)
          .where((expressions) =>
            expressions.or([
              expressions('expires_at', 'is', null),
              expressions('expires_at', '>', now),
            ]),
          )
          .executeTakeFirst();
        await transaction
          .updateTable('shelf_artifacts')
          .set({
            deleted_at: now,
            recoverable_until: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000),
            deleted_by_actor_id: artifact.actor_id,
            deleted_share_count: Number(revoked.numUpdatedRows),
            deletion_reason: 'retention',
            auto_trash_at: null,
          })
          .where('artifact_id', '=', artifact.artifact_id)
          .executeTakeFirstOrThrow();
        trashed += 1;
      }
      return trashed;
    });
  }

  async #purgeTrashedArtifacts(request: {
    purgedAt: Date;
    limit?: number;
    expiredOnly?: boolean;
    installationId?: string;
    workspaceId?: string;
    artifactId?: string;
  }): Promise<number> {
    return this.#database.transaction().execute(async (transaction) => {
      let query = transaction
        .selectFrom('shelf_artifacts')
        .select(['installation_id', 'workspace_id', 'artifact_id'])
        .where('deleted_at', 'is not', null);
      if (request.expiredOnly === true) {
        query = query.where('recoverable_until', '<=', request.purgedAt);
      }
      if (request.installationId !== undefined) {
        query = query.where('installation_id', '=', request.installationId);
      }
      if (request.workspaceId !== undefined) {
        query = query.where('workspace_id', '=', request.workspaceId);
      }
      if (request.artifactId !== undefined) {
        query = query.where('artifact_id', '=', request.artifactId);
      }
      let ordered = query.orderBy('recoverable_until', 'asc').orderBy('artifact_id', 'asc');
      if (request.limit !== undefined) ordered = ordered.limit(request.limit);
      const locked = ordered.forUpdate();
      const artifacts = await (
        request.expiredOnly === true ? locked.skipLocked() : locked
      ).execute();
      for (const artifact of artifacts) {
        const contents = await sql<{ content_id: string }>`
          select distinct content_id
          from (
            select content_id
            from shelf_revisions
            where installation_id = ${artifact.installation_id}
              and workspace_id = ${artifact.workspace_id}
              and artifact_id = ${artifact.artifact_id}
            union all
            select content_id
            from shelf_revision_entries
            where installation_id = ${artifact.installation_id}
              and workspace_id = ${artifact.workspace_id}
              and artifact_id = ${artifact.artifact_id}
              and content_id is not null
            union all
            select content_id
            from shelf_live_slot_versions
            where artifact_id = ${artifact.artifact_id} and content_id is not null
            union all
            select content_id from shelf_live_assets where artifact_id = ${artifact.artifact_id}
          ) as content
        `.execute(transaction);
        for (const content of contents.rows) {
          await transaction
            .insertInto('shelf_content_purge_queue')
            .values({
              content_id: content.content_id,
              artifact_id: artifact.artifact_id,
              queued_at: request.purgedAt,
              attempts: 0,
              last_attempt_at: null,
            })
            .onConflict((conflict) => conflict.column('content_id').doNothing())
            .execute();
        }
        await transaction
          .deleteFrom('shelf_comment_posts')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where(
            'thread_id',
            'in',
            transaction
              .selectFrom('shelf_comment_threads')
              .select('thread_id')
              .where('installation_id', '=', artifact.installation_id)
              .where('workspace_id', '=', artifact.workspace_id)
              .where('artifact_id', '=', artifact.artifact_id),
          )
          .execute();
        await transaction
          .deleteFrom('shelf_comment_threads')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .execute();
        await transaction
          .deleteFrom('shelf_share_session_receipts')
          .where(
            'share_id',
            'in',
            transaction
              .selectFrom('shelf_shares')
              .select('share_id')
              .where('installation_id', '=', artifact.installation_id)
              .where('workspace_id', '=', artifact.workspace_id)
              .where('artifact_id', '=', artifact.artifact_id),
          )
          .execute();
        await transaction
          .deleteFrom('shelf_share_idempotency')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where(
            'share_id',
            'in',
            transaction
              .selectFrom('shelf_shares')
              .select('share_id')
              .where('artifact_id', '=', artifact.artifact_id),
          )
          .execute();
        await transaction
          .deleteFrom('shelf_shares')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .execute();
        await transaction
          .deleteFrom('shelf_artifact_recovery_idempotency')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .execute();
        await transaction
          .deleteFrom('shelf_idempotency')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where(
            'revision_id',
            'in',
            transaction
              .selectFrom('shelf_revisions')
              .select('revision_id')
              .where('artifact_id', '=', artifact.artifact_id),
          )
          .execute();
        await transaction
          .deleteFrom('shelf_revision_entries')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .execute();
        await transaction
          .deleteFrom('shelf_revisions')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .execute();
        await transaction
          .deleteFrom('shelf_artifacts')
          .where('installation_id', '=', artifact.installation_id)
          .where('workspace_id', '=', artifact.workspace_id)
          .where('artifact_id', '=', artifact.artifact_id)
          .executeTakeFirstOrThrow();
      }
      return artifacts.length;
    });
  }

  purgeTrashedArtifacts(request: {
    installationId: string;
    workspaceId: string;
    purgedAt: string;
    artifactId?: string;
  }): Promise<number> {
    return this.#purgeTrashedArtifacts({
      installationId: request.installationId,
      workspaceId: request.workspaceId,
      ...(request.artifactId === undefined ? {} : { artifactId: request.artifactId }),
      purgedAt: new Date(request.purgedAt),
    });
  }

  purgeExpiredArtifacts(now: Date, limit: number): Promise<number> {
    return this.#purgeTrashedArtifacts({ purgedAt: now, limit, expiredOnly: true });
  }

  async listQueuedContentPurges(limit: number) {
    const result = await sql<{
      content_id: string;
      artifact_id: string;
      attempts: number;
    }>`
      select queue.content_id, queue.artifact_id, queue.attempts
      from shelf_content_purge_queue as queue
      where not exists (
        select 1
        from shelf_revisions as revision
        where revision.content_id = queue.content_id
        union all
        select 1
        from shelf_revision_entries as entry
        where entry.content_id = queue.content_id
        union all
        select 1
        from shelf_live_slot_versions as version
        where version.content_id = queue.content_id
        union all
        select 1
        from shelf_live_assets as asset
        where asset.content_id = queue.content_id
      )
      order by queue.last_attempt_at asc nulls first, queue.queued_at asc, queue.content_id asc
      limit ${limit}
    `.execute(this.#database);
    return result.rows;
  }

  async completeContentPurge(contentId: string): Promise<void> {
    await this.#database
      .deleteFrom('shelf_content_purge_queue')
      .where('content_id', '=', contentId)
      .execute();
  }

  async failContentPurge(contentId: string, attemptedAt: Date): Promise<void> {
    await this.#database
      .updateTable('shelf_content_purge_queue')
      .set({ attempts: sql`attempts + 1`, last_attempt_at: attemptedAt })
      .where('content_id', '=', contentId)
      .execute();
  }
}
