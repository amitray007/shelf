import type {
  ArtifactCatalogRepository,
  ArtifactLifecycleRepository,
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
  RestoreIdempotencyNamespace,
  RestoreIdempotencyRecord,
  RevisionComparisonRepository,
  RevisionRepository,
  StoredArtifact,
  StoredArtifactRevision,
  StoredFolderEntry,
  StoredFolderRestore,
  StoredFolderRevision,
  StoredRestore,
  StoredRevision,
  StoredTrashedArtifact,
} from '@shelf/core';
import { initialArtifactNameFromFileName } from '@shelf/core';

function namespaceKey(namespace: {
  installationId: string;
  workspaceId: string;
  actorId: string;
  operation: string;
  key: string;
}): string {
  return [
    namespace.installationId,
    namespace.workspaceId,
    namespace.actorId,
    namespace.operation,
    namespace.key,
  ].join('\u0000');
}

/** Process-local validation adapter. It deliberately does not settle Shelf's persistence model. */
export class MemoryRevisionRepository
  implements
    RevisionRepository,
    ArtifactCatalogRepository,
    ArtifactLifecycleRepository,
    ArtifactRetentionRepository,
    FolderRevisionRepository,
    RevisionComparisonRepository
{
  readonly #artifacts = new Map<string, StoredArtifact>();
  readonly #artifactRevisions = new Map<string, StoredArtifactRevision[]>();
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #folderIdempotency = new Map<string, FolderIdempotencyRecord>();
  readonly #folderRevisions = new Map<string, StoredFolderRevision>();
  readonly #folderEntries = new Map<string, readonly StoredFolderEntry[]>();
  readonly #restoreIdempotency = new Map<string, RestoreIdempotencyRecord>();
  readonly #revisions = new Map<string, StoredRevision>();
  readonly #deletions = new Map<
    string,
    {
      deletedAt: string;
      recoverableUntil: string;
      revokedShareCount: number;
      reason: 'manual' | 'retention';
    }
  >();

  #isActive(artifactId: string): boolean {
    return !this.#deletions.has(artifactId);
  }

  async findIdempotency(namespace: IdempotencyNamespace): Promise<IdempotencyRecord | undefined> {
    return this.#idempotency.get(namespaceKey(namespace));
  }

  async commitPublish(input: CommitPublishInput): Promise<CommitPublishOutcome> {
    // This method has no suspension point. JavaScript's run-to-completion rule makes the read and
    // both writes one process-local linearization point for concurrent callers.
    const key = namespaceKey(input.namespace);
    if (this.#folderIdempotency.has(key)) return { status: 'conflict' };
    const existing = this.#idempotency.get(key);
    if (existing !== undefined) {
      return existing.fingerprint === input.fingerprint && existing.result !== undefined
        ? { status: 'replayed', result: existing.result }
        : { status: 'conflict' };
    }

    const record = Object.freeze({ fingerprint: input.fingerprint, result: input.result });
    const previous = this.#artifacts.get(input.result.artifactId);
    if (
      previous !== undefined &&
      (previous.installationId !== input.result.installationId ||
        previous.workspaceId !== input.result.workspaceId ||
        !this.#isActive(input.result.artifactId))
    ) {
      throw new Error('Artifact identity belongs to another workspace.');
    }
    const history = this.#artifactRevisions.get(input.result.artifactId) ?? [];
    const createdAt = new Date().toISOString();
    const revision: StoredArtifactRevision = {
      revisionId: input.result.revisionId,
      revisionNumber: history.length + 1,
      originalFileName: input.result.originalFileName,
      mediaType: input.result.mediaType,
      contentHash: input.result.content.contentHash,
      byteCount: input.result.content.byteCount,
      createdAt,
      provenance: input.result.provenance,
      publisherMetadata: input.result.publisherMetadata,
    };
    this.#artifactRevisions.set(input.result.artifactId, [...history, revision]);
    this.#artifacts.set(input.result.artifactId, {
      installationId: input.result.installationId,
      workspaceId: input.result.workspaceId,
      artifactId: input.result.artifactId,
      kind: 'file',
      name: previous?.name ?? initialArtifactNameFromFileName(input.result.originalFileName),
      createdAt: previous?.createdAt ?? createdAt,
      updatedAt: createdAt,
      retentionMode: previous?.retentionMode ?? 'automatic',
      autoTrashAt:
        previous?.retentionMode === 'keep'
          ? null
          : new Date(Date.parse(createdAt) + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      latestRevision: revision,
    });
    this.#revisions.set(input.result.revisionId, input.result);
    this.#idempotency.set(key, record);
    return { status: 'committed', result: input.result };
  }

  async findFolderIdempotency(
    namespace: IdempotencyNamespace,
  ): Promise<FolderIdempotencyRecord | undefined> {
    const key = namespaceKey(namespace);
    return (
      this.#folderIdempotency.get(key) ??
      (this.#idempotency.has(key)
        ? { fingerprint: this.#idempotency.get(key)?.fingerprint ?? '' }
        : undefined)
    );
  }

  async commitFolderPublish(input: CommitFolderPublishInput): Promise<CommitFolderPublishOutcome> {
    const key = namespaceKey(input.namespace);
    const existing = await this.findFolderIdempotency(input.namespace);
    if (existing !== undefined) {
      return existing.fingerprint === input.fingerprint && existing.result !== undefined
        ? { status: 'replayed', result: existing.result }
        : { status: 'conflict' };
    }
    const previous = this.#artifacts.get(input.result.artifactId);
    if (
      previous !== undefined &&
      (previous.installationId !== input.result.installationId ||
        previous.workspaceId !== input.result.workspaceId ||
        previous.kind !== 'folder' ||
        !this.#isActive(input.result.artifactId))
    ) {
      throw new Error('Folder artifact identity is invalid.');
    }
    const history = this.#artifactRevisions.get(input.result.artifactId) ?? [];
    const createdAt = new Date().toISOString();
    const revision: StoredArtifactRevision = {
      kind: 'folder',
      revisionId: input.result.revisionId,
      revisionNumber: history.length + 1,
      rootName: input.result.rootName,
      contentHash: input.result.manifest.contentHash,
      byteCount: input.result.totalByteCount,
      fileCount: input.result.fileCount,
      createdAt,
      provenance: input.result.provenance,
      publisherMetadata: input.result.publisherMetadata,
    };
    this.#artifactRevisions.set(input.result.artifactId, [...history, revision]);
    this.#artifacts.set(input.result.artifactId, {
      installationId: input.result.installationId,
      workspaceId: input.result.workspaceId,
      artifactId: input.result.artifactId,
      kind: 'folder',
      name: previous?.name ?? initialArtifactNameFromFileName(input.result.rootName),
      createdAt: previous?.createdAt ?? createdAt,
      updatedAt: createdAt,
      retentionMode: previous?.retentionMode ?? 'automatic',
      autoTrashAt:
        previous?.retentionMode === 'keep'
          ? null
          : new Date(Date.parse(createdAt) + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      latestRevision: revision,
    });
    this.#folderRevisions.set(input.result.revisionId, input.result);
    this.#folderEntries.set(input.result.revisionId, [...input.entries]);
    this.#folderIdempotency.set(key, {
      fingerprint: input.fingerprint,
      result: input.result,
    });
    return { status: 'committed', result: input.result };
  }

  async findFolderRevision(revisionId: string): Promise<StoredFolderRevision | undefined> {
    const revision = this.#folderRevisions.get(revisionId);
    return revision !== undefined && this.#isActive(revision.artifactId) ? revision : undefined;
  }

  async findFolderEntry(request: {
    installationId: string;
    revisionId: string;
    path: string;
  }): Promise<StoredFolderEntry | undefined> {
    const revision = this.#folderRevisions.get(request.revisionId);
    if (
      revision === undefined ||
      revision.installationId !== request.installationId ||
      !this.#isActive(revision.artifactId)
    ) {
      return undefined;
    }
    return this.#folderEntries
      .get(request.revisionId)
      ?.find((entry) => entry.path === request.path);
  }

  async listFolderEntries(request: {
    installationId: string;
    revisionId: string;
    limit: number;
    afterPath?: string;
  }) {
    const revision = this.#folderRevisions.get(request.revisionId);
    if (
      revision === undefined ||
      revision.installationId !== request.installationId ||
      !this.#isActive(revision.artifactId)
    ) {
      return { items: [] };
    }
    const ordered = [...(this.#folderEntries.get(request.revisionId) ?? [])]
      .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)))
      .filter((entry) => request.afterPath === undefined || entry.path > request.afterPath);
    const hasMore = ordered.length > request.limit;
    const items = ordered.slice(0, request.limit);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined ? { nextPath: last.path } : {}),
    };
  }

  async findRevision(revisionId: string): Promise<StoredRevision | undefined> {
    const revision = this.#revisions.get(revisionId);
    return revision !== undefined && this.#isActive(revision.artifactId) ? revision : undefined;
  }

  async findComparableRevision(revisionId: string) {
    const file = this.#revisions.get(revisionId);
    if (file !== undefined && this.#isActive(file.artifactId)) {
      return { ...file, kind: 'file' as const };
    }
    const folder = this.#folderRevisions.get(revisionId);
    return folder !== undefined && this.#isActive(folder.artifactId) ? folder : undefined;
  }

  async findArtifactIdentity(artifactId: string) {
    const artifact = this.#artifacts.get(artifactId);
    return artifact === undefined || !this.#isActive(artifactId)
      ? undefined
      : {
          artifactId: artifact.artifactId,
          installationId: artifact.installationId,
          workspaceId: artifact.workspaceId,
          ...(artifact.kind === undefined ? {} : { kind: artifact.kind }),
        };
  }

  async findArtifact(artifactId: string): Promise<StoredArtifact | undefined> {
    return this.#isActive(artifactId) ? this.#artifacts.get(artifactId) : undefined;
  }

  async renameArtifact(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    name: string;
  }): Promise<StoredArtifact | undefined> {
    const artifact = this.#artifacts.get(request.artifactId);
    if (
      artifact === undefined ||
      artifact.installationId !== request.installationId ||
      artifact.workspaceId !== request.workspaceId ||
      !this.#isActive(request.artifactId)
    ) {
      return undefined;
    }
    const renamed = { ...artifact, name: request.name, updatedAt: new Date().toISOString() };
    this.#artifacts.set(request.artifactId, renamed);
    return renamed;
  }

  async findRestoreIdempotency(
    namespace: RestoreIdempotencyNamespace,
  ): Promise<RestoreIdempotencyRecord | undefined> {
    return this.#restoreIdempotency.get(namespaceKey(namespace));
  }

  async commitRestore(input: CommitRestoreInput): Promise<CommitRestoreOutcome> {
    const key = namespaceKey(input.namespace);
    const existing = this.#restoreIdempotency.get(key);
    if (existing !== undefined) {
      return existing.fingerprint === input.fingerprint
        ? {
            status: 'replayed',
            result: existing.result,
            revisionNumber: existing.revisionNumber,
          }
        : { status: 'conflict' };
    }
    const artifact = this.#artifacts.get(input.result.artifactId);
    const source =
      input.result.kind === 'folder'
        ? this.#folderRevisions.get(input.result.provenance.source.revisionId)
        : this.#revisions.get(input.result.provenance.source.revisionId);
    if (
      artifact === undefined ||
      !this.#isActive(input.result.artifactId) ||
      source === undefined ||
      artifact.installationId !== input.result.installationId ||
      artifact.workspaceId !== input.result.workspaceId ||
      source.installationId !== input.result.installationId ||
      source.workspaceId !== input.result.workspaceId ||
      source.artifactId !== input.result.artifactId
    ) {
      throw new Error('Restore identity is invalid.');
    }
    const history = this.#artifactRevisions.get(input.result.artifactId) ?? [];
    const createdAt = new Date().toISOString();
    if (input.result.kind === 'folder') {
      if (source.kind !== 'folder' || artifact.kind !== 'folder') {
        throw new Error('Folder restore identity is invalid.');
      }
      const result: StoredFolderRestore = {
        ...input.result,
        manifest: { ...source.manifest },
        rootName: source.rootName,
        totalByteCount: source.totalByteCount,
        fileCount: source.fileCount,
        publisherMetadata: { ...source.publisherMetadata },
      };
      const revisionNumber = history.length + 1;
      const revision: StoredArtifactRevision = {
        kind: 'folder',
        revisionId: result.revisionId,
        revisionNumber,
        rootName: result.rootName,
        contentHash: result.manifest.contentHash,
        byteCount: result.totalByteCount,
        fileCount: result.fileCount,
        createdAt,
        provenance: result.provenance,
        publisherMetadata: result.publisherMetadata,
      };
      this.#artifactRevisions.set(result.artifactId, [...history, revision]);
      this.#artifacts.set(result.artifactId, {
        ...artifact,
        updatedAt: createdAt,
        autoTrashAt:
          artifact.retentionMode === 'keep'
            ? null
            : new Date(Date.parse(createdAt) + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        latestRevision: revision,
      });
      this.#folderRevisions.set(result.revisionId, result);
      this.#folderEntries.set(result.revisionId, [
        ...(this.#folderEntries.get(source.revisionId) ?? []),
      ]);
      this.#restoreIdempotency.set(key, { fingerprint: input.fingerprint, result, revisionNumber });
      return { status: 'committed', result, revisionNumber };
    }
    if (source.kind === 'folder') throw new Error('File restore identity is invalid.');
    const result: StoredRestore = {
      ...input.result,
      content: { ...source.content },
      originalFileName: source.originalFileName,
      mediaType: source.mediaType,
      publisherMetadata: { ...source.publisherMetadata },
    };
    const revisionNumber = history.length + 1;
    const revision: StoredArtifactRevision = {
      revisionId: result.revisionId,
      revisionNumber,
      originalFileName: result.originalFileName,
      mediaType: result.mediaType,
      contentHash: result.content.contentHash,
      byteCount: result.content.byteCount,
      createdAt,
      provenance: result.provenance,
      publisherMetadata: result.publisherMetadata,
    };
    this.#artifactRevisions.set(result.artifactId, [...history, revision]);
    this.#artifacts.set(result.artifactId, {
      ...artifact,
      updatedAt: createdAt,
      autoTrashAt:
        artifact.retentionMode === 'keep'
          ? null
          : new Date(Date.parse(createdAt) + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      latestRevision: revision,
    });
    this.#revisions.set(result.revisionId, result);
    this.#restoreIdempotency.set(key, { fingerprint: input.fingerprint, result, revisionNumber });
    return { status: 'committed', result, revisionNumber };
  }

  async listArtifacts(request: Parameters<ArtifactCatalogRepository['listArtifacts']>[0]) {
    const timestamp = (artifact: StoredArtifact) =>
      request.sort === 'created' ? artifact.createdAt : artifact.updatedAt;
    const direction = request.order === 'asc' ? 1 : -1;
    const ordered = [...this.#artifacts.values()]
      .filter(
        (artifact) =>
          this.#isActive(artifact.artifactId) &&
          artifact.installationId === request.installationId &&
          artifact.workspaceId === request.workspaceId &&
          (request.kind === undefined ||
            (artifact.kind === 'live' ? 'live' : 'static') === request.kind) &&
          (request.liveType === undefined || artifact.liveType === request.liveType) &&
          (request.search === undefined ||
            [
              artifact.artifactId,
              artifact.name,
              artifact.latestRevision.publisherMetadata.title,
              artifact.latestRevision.publisherMetadata.description,
              'rootName' in artifact.latestRevision
                ? artifact.latestRevision.rootName
                : artifact.latestRevision.originalFileName,
            ].some(
              (value) =>
                value?.toLocaleLowerCase().includes(request.search?.toLocaleLowerCase() ?? '') ===
                true,
            )),
      )
      .sort(
        (left, right) =>
          direction * timestamp(left).localeCompare(timestamp(right)) ||
          left.artifactId.localeCompare(right.artifactId),
      )
      .filter((artifact) => {
        if (request.after === undefined) return true;
        const candidateTimestamp = timestamp(artifact);
        return (
          (request.order === 'asc'
            ? candidateTimestamp > request.after.timestamp
            : candidateTimestamp < request.after.timestamp) ||
          (candidateTimestamp === request.after.timestamp &&
            artifact.artifactId > request.after.artifactId)
        );
      });
    const hasMore = ordered.length > request.limit;
    const items = ordered.slice(0, request.limit);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined
        ? { next: { timestamp: timestamp(last), artifactId: last.artifactId } }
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
    const artifact = this.#artifacts.get(request.artifactId);
    if (
      artifact === undefined ||
      !this.#isActive(request.artifactId) ||
      artifact.installationId !== request.installationId ||
      artifact.workspaceId !== request.workspaceId
    ) {
      return undefined;
    }
    const updated: StoredArtifact = {
      ...artifact,
      retentionMode: request.mode,
      autoTrashAt:
        request.mode === 'keep'
          ? null
          : new Date(Date.parse(request.changedAt) + 30 * 24 * 60 * 60 * 1_000).toISOString(),
      updatedAt: request.changedAt,
    };
    this.#artifacts.set(request.artifactId, updated);
    return structuredClone(updated);
  }

  async findTrashedArtifact(artifactId: string): Promise<StoredTrashedArtifact | undefined> {
    const artifact = this.#artifacts.get(artifactId);
    const deletion = this.#deletions.get(artifactId);
    if (artifact === undefined || deletion === undefined) return undefined;
    return {
      artifact: structuredClone(artifact),
      deletedAt: deletion.deletedAt,
      purgeAt: deletion.recoverableUntil,
      reason: deletion.reason,
    };
  }

  async listTrashedArtifacts(request: {
    installationId: string;
    workspaceId: string;
    limit: number;
    search?: string;
    after?: { deletedAt: string; artifactId: string };
  }) {
    const search = request.search?.toLocaleLowerCase();
    const ordered = [...this.#deletions.entries()]
      .flatMap(([artifactId, deletion]): StoredTrashedArtifact[] => {
        const artifact = this.#artifacts.get(artifactId);
        if (
          artifact === undefined ||
          artifact.installationId !== request.installationId ||
          artifact.workspaceId !== request.workspaceId
        ) {
          return [];
        }
        if (
          search !== undefined &&
          ![
            artifact.artifactId,
            artifact.name,
            artifact.latestRevision.publisherMetadata.title,
            artifact.latestRevision.publisherMetadata.description,
            'rootName' in artifact.latestRevision
              ? artifact.latestRevision.rootName
              : artifact.latestRevision.originalFileName,
          ].some((value) => value?.toLocaleLowerCase().includes(search) === true)
        ) {
          return [];
        }
        return [
          {
            artifact: structuredClone(artifact),
            deletedAt: deletion.deletedAt,
            purgeAt: deletion.recoverableUntil,
            reason: deletion.reason,
          },
        ];
      })
      .sort(
        (left, right) =>
          right.deletedAt.localeCompare(left.deletedAt) ||
          left.artifact.artifactId.localeCompare(right.artifact.artifactId),
      )
      .filter((item) => {
        if (request.after === undefined) return true;
        return (
          item.deletedAt < request.after.deletedAt ||
          (item.deletedAt === request.after.deletedAt &&
            item.artifact.artifactId > request.after.artifactId)
        );
      });
    const hasMore = ordered.length > request.limit;
    const items = ordered.slice(0, request.limit);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined
        ? { next: { deletedAt: last.deletedAt, artifactId: last.artifact.artifactId } }
        : {}),
    };
  }

  async purgeTrashedArtifacts(request: {
    installationId: string;
    workspaceId: string;
    purgedAt: string;
    artifactId?: string;
  }): Promise<number> {
    const artifactIds = [...this.#deletions.keys()].filter((artifactId) => {
      const artifact = this.#artifacts.get(artifactId);
      return (
        artifact !== undefined &&
        artifact.installationId === request.installationId &&
        artifact.workspaceId === request.workspaceId &&
        (request.artifactId === undefined || artifactId === request.artifactId)
      );
    });
    for (const artifactId of artifactIds) {
      this.#artifacts.delete(artifactId);
      this.#artifactRevisions.delete(artifactId);
      this.#deletions.delete(artifactId);
      for (const [revisionId, revision] of this.#revisions) {
        if (revision.artifactId === artifactId) this.#revisions.delete(revisionId);
      }
      for (const [revisionId, revision] of this.#folderRevisions) {
        if (revision.artifactId !== artifactId) continue;
        this.#folderRevisions.delete(revisionId);
        this.#folderEntries.delete(revisionId);
      }
      for (const [key, record] of this.#idempotency) {
        if (record.result?.artifactId === artifactId) this.#idempotency.delete(key);
      }
      for (const [key, record] of this.#folderIdempotency) {
        if (record.result?.artifactId === artifactId) this.#folderIdempotency.delete(key);
      }
      for (const [key, record] of this.#restoreIdempotency) {
        if (record.result.artifactId === artifactId) this.#restoreIdempotency.delete(key);
      }
    }
    return artifactIds.length;
  }

  async listArtifactRevisions(request: {
    installationId: string;
    artifactId: string;
    limit: number;
    order: 'newest' | 'oldest';
    cursorRevisionNumber?: number;
  }) {
    const artifact = this.#isActive(request.artifactId)
      ? this.#artifacts.get(request.artifactId)
      : undefined;
    if (artifact === undefined || artifact.installationId !== request.installationId) {
      return { items: [] };
    }
    const ordered = [...(this.#artifactRevisions.get(request.artifactId) ?? [])]
      .filter(
        (revision) =>
          request.cursorRevisionNumber === undefined ||
          (request.order === 'newest'
            ? revision.revisionNumber < request.cursorRevisionNumber
            : revision.revisionNumber > request.cursorRevisionNumber),
      )
      .sort((left, right) =>
        request.order === 'newest'
          ? right.revisionNumber - left.revisionNumber
          : left.revisionNumber - right.revisionNumber,
      );
    const hasMore = ordered.length > request.limit;
    const items = ordered.slice(0, request.limit);
    const last = items.at(-1);
    return {
      items,
      ...(hasMore && last !== undefined ? { nextRevisionNumber: last.revisionNumber } : {}),
    };
  }

  async findManagedRevisionNumbers(request: {
    installationId: string;
    workspaceId: string;
    revisionIds: readonly string[];
  }) {
    return request.revisionIds.flatMap((revisionId) => {
      const stored = this.#revisions.get(revisionId) ?? this.#folderRevisions.get(revisionId);
      if (
        stored?.installationId !== request.installationId ||
        stored.workspaceId !== request.workspaceId
      ) {
        return [];
      }
      const { artifactId } = stored;
      const descriptor = this.#artifactRevisions
        .get(artifactId)
        ?.find((candidate) => candidate.revisionId === revisionId);
      return descriptor === undefined
        ? []
        : [{ artifactId, revisionId, revisionNumber: descriptor.revisionNumber }];
    });
  }

  findArtifactDeletionState(artifactId: string) {
    const artifact = this.#artifacts.get(artifactId);
    if (artifact === undefined) return undefined;
    const deletion = this.#deletions.get(artifactId);
    return {
      artifact: structuredClone(artifact),
      deletedAt: deletion?.deletedAt ?? null,
      recoverableUntil: deletion?.recoverableUntil ?? null,
      revokedShareCount: deletion?.revokedShareCount ?? null,
      deletionReason: deletion?.reason ?? null,
    };
  }

  markArtifactDeleted(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    deletedAt: string;
    recoverableUntil: string;
    revokedShareCount: number;
    reason: 'manual' | 'retention';
  }) {
    const artifact = this.#artifacts.get(request.artifactId);
    if (
      artifact === undefined ||
      artifact.installationId !== request.installationId ||
      artifact.workspaceId !== request.workspaceId
    ) {
      return undefined;
    }
    const existing = this.#deletions.get(request.artifactId);
    if (existing !== undefined) return { ...existing };
    const deletion = {
      deletedAt: request.deletedAt,
      recoverableUntil: request.recoverableUntil,
      revokedShareCount: request.revokedShareCount,
      reason: request.reason,
    };
    this.#deletions.set(request.artifactId, deletion);
    return { ...deletion };
  }

  recoverArtifactState(request: {
    installationId: string;
    workspaceId: string;
    artifactId: string;
    recoveredAt: string;
  }) {
    const artifact = this.#artifacts.get(request.artifactId);
    const deletion = this.#deletions.get(request.artifactId);
    if (
      artifact === undefined ||
      deletion === undefined ||
      artifact.installationId !== request.installationId ||
      artifact.workspaceId !== request.workspaceId
    ) {
      return { status: 'not-found' as const };
    }
    if (Date.parse(deletion.recoverableUntil) <= Date.parse(request.recoveredAt)) {
      return { status: 'expired' as const };
    }
    this.#deletions.delete(request.artifactId);
    const recovered = {
      ...artifact,
      updatedAt: request.recoveredAt,
      retentionMode: 'automatic' as const,
      autoTrashAt: new Date(
        Date.parse(request.recoveredAt) + 7 * 24 * 60 * 60 * 1_000,
      ).toISOString(),
    };
    this.#artifacts.set(request.artifactId, recovered);
    return { status: 'recovered' as const, artifact: structuredClone(recovered) };
  }
}
