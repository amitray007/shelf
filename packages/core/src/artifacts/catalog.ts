import {
  type Artifact,
  type ArtifactListKind,
  type ArtifactPage,
  type ArtifactRetentionMode,
  type ArtifactRevision,
  type ArtifactRevisionPage,
  type PublisherMetadata,
  type LiveType,
  READ_REVISION_OPERATION,
} from '@shelf/contracts';

import { boundaryFailure, ShelfCoreError } from '../errors.js';
import type { Authorizer } from '../publishing/ports.js';
import { ArtifactNotFoundError } from '../publishing/publish.js';

const OPAQUE_ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{22}$/u;
const OPAQUE_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,2048}$/u;
const CURSOR_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z$/u;

interface StoredArtifactRevisionCommon {
  revisionId: string;
  revisionNumber: number;
  contentHash: string;
  byteCount: number;
  fileCount?: number;
  createdAt: string;
  provenance: ArtifactRevision['provenance'];
  publisherMetadata: PublisherMetadata;
}

export interface StoredFileArtifactRevision extends StoredArtifactRevisionCommon {
  kind?: 'file';
  originalFileName: string;
  mediaType: string;
}

export interface StoredFolderArtifactRevision extends StoredArtifactRevisionCommon {
  kind: 'folder';
  rootName: string;
  fileCount: number;
}

interface StoredLiveArtifactRevision extends Omit<StoredFolderArtifactRevision, 'kind'> {
  kind: 'live';
}

export type StoredArtifactRevision =
  | StoredFileArtifactRevision
  | StoredFolderArtifactRevision
  | StoredLiveArtifactRevision;
export type ArtifactRevisionOrder = 'newest' | 'oldest';
export type ArtifactSort = 'created' | 'updated';
export type ArtifactSortOrder = 'asc' | 'desc';

export interface StoredArtifact {
  installationId: string;
  workspaceId: string;
  artifactId: string;
  kind?: 'file' | 'folder' | 'live';
  liveType?: LiveType;
  name: string;
  createdAt: string;
  updatedAt: string;
  retentionMode: ArtifactRetentionMode;
  autoTrashAt: string | null;
  latestRevision: StoredArtifactRevision;
}

export interface ArtifactCatalogRepository {
  findArtifact(artifactId: string): Promise<StoredArtifact | undefined>;
  listArtifacts(request: {
    installationId: string;
    workspaceId: string;
    limit: number;
    sort: ArtifactSort;
    order: ArtifactSortOrder;
    search?: string;
    kind?: ArtifactListKind;
    liveType?: LiveType;
    after?: { timestamp: string; artifactId: string };
  }): Promise<{ items: StoredArtifact[]; next?: { timestamp: string; artifactId: string } }>;
  listArtifactRevisions(request: {
    installationId: string;
    artifactId: string;
    limit: number;
    order: ArtifactRevisionOrder;
    cursorRevisionNumber?: number;
  }): Promise<{ items: StoredArtifactRevision[]; nextRevisionNumber?: number }>;
}

export class InvalidArtifactCatalogRequestError extends ShelfCoreError {
  constructor(field: 'cursor' | 'limit' | 'search') {
    super('INVALID_REQUEST', 'The artifact catalog request is invalid.', {
      retryable: false,
      details: [{ field, reason: `must be a valid ${field}` }],
    });
    this.name = 'InvalidArtifactCatalogRequestError';
  }
}

function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...value }), 'utf8').toString('base64url');
}

function decodeCursor(value: string, kind: 'artifacts' | 'revisions'): Record<string, unknown> {
  try {
    if (!OPAQUE_CURSOR_PATTERN.test(value)) throw new Error('invalid cursor');
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).v !== 1 ||
      (parsed as Record<string, unknown>).kind !== kind
    ) {
      throw new Error('invalid cursor');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new InvalidArtifactCatalogRequestError('cursor');
  }
}

function limit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new InvalidArtifactCatalogRequestError('limit');
  }
  return value;
}

/** Accepts database microseconds and the milliseconds that earlier cursors carry. */
function isCursorInstant(value: string): boolean {
  if (!CURSOR_INSTANT_PATTERN.test(value)) return false;
  const milliseconds = value.replace(/(\.\d{3})\d{3}Z$/u, '$1Z');
  const timestamp = Date.parse(milliseconds);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === milliseconds;
}

function artifactCursor(
  value: string | undefined,
  sort: ArtifactSort,
  order: ArtifactSortOrder,
  search: string | undefined,
  kind: ArtifactListKind | undefined,
  liveType: LiveType | undefined,
) {
  if (value === undefined) return undefined;
  const cursor = decodeCursor(value, 'artifacts');
  if (
    cursor.sort !== sort ||
    cursor.order !== order ||
    cursor.search !== search ||
    cursor.artifactKind !== kind ||
    cursor.liveType !== liveType ||
    typeof cursor.timestamp !== 'string' ||
    !isCursorInstant(cursor.timestamp) ||
    typeof cursor.artifactId !== 'string' ||
    !OPAQUE_ARTIFACT_ID_PATTERN.test(cursor.artifactId)
  ) {
    throw new InvalidArtifactCatalogRequestError('cursor');
  }
  return { timestamp: cursor.timestamp, artifactId: cursor.artifactId };
}

function artifactSort(value: ArtifactSort | undefined): ArtifactSort {
  return value ?? 'updated';
}

function artifactSortOrder(value: ArtifactSortOrder | undefined): ArtifactSortOrder {
  return value ?? 'desc';
}

function artifactSearch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length > 200) throw new InvalidArtifactCatalogRequestError('search');
  return normalized;
}

function revisionCursor(
  value: string | undefined,
  order: ArtifactRevisionOrder,
): number | undefined {
  if (value === undefined) return undefined;
  const cursor = decodeCursor(value, 'revisions');
  if (
    cursor.order !== order ||
    !Number.isSafeInteger(cursor.revisionNumber) ||
    (cursor.revisionNumber as number) < 1
  ) {
    throw new InvalidArtifactCatalogRequestError('cursor');
  }
  return cursor.revisionNumber as number;
}

function revisionOrder(value: ArtifactRevisionOrder | undefined): ArtifactRevisionOrder {
  return value ?? 'newest';
}

export function storedRevisionToArtifactRevision(stored: StoredArtifactRevision): ArtifactRevision {
  const provenance =
    stored.provenance.classification === 'restore'
      ? {
          classification: 'restore' as const,
          observed: { ...stored.provenance.observed },
          source: { ...stored.provenance.source },
        }
      : {
          classification: 'direct-publish' as const,
          observed: { ...stored.provenance.observed },
        };
  if (stored.kind === 'live') {
    return {
      ...stored,
      provenance,
      publisherMetadata: { ...stored.publisherMetadata },
      paths: { revision: `/api/v1/revisions/${stored.revisionId}` },
    };
  }
  if (stored.kind === 'folder') {
    return {
      ...stored,
      kind: 'folder',
      provenance,
      publisherMetadata: { ...stored.publisherMetadata },
      paths: {
        revision: `/api/v1/revisions/${stored.revisionId}`,
        tree: `/api/v1/revisions/${stored.revisionId}/tree`,
      },
    };
  }
  return {
    ...stored,
    kind: 'file',
    fileCount: 1,
    provenance,
    publisherMetadata: { ...stored.publisherMetadata },
    paths: {
      revision: `/api/v1/revisions/${stored.revisionId}`,
      content: `/api/v1/revisions/${stored.revisionId}/content`,
    },
  };
}

export function storedArtifactToArtifact(stored: StoredArtifact): Artifact {
  return {
    apiVersion: 'v1',
    workspaceId: stored.workspaceId,
    artifactId: stored.artifactId,
    kind: stored.kind ?? stored.latestRevision.kind ?? 'file',
    ...(stored.liveType === undefined ? {} : { liveType: stored.liveType }),
    name: stored.name,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    retention: {
      mode: stored.retentionMode,
      trashAt: stored.autoTrashAt,
    },
    latestRevision: storedRevisionToArtifactRevision(stored.latestRevision),
    paths: {
      artifact: `/api/v1/artifacts/${stored.artifactId}`,
      revisions: `/api/v1/artifacts/${stored.artifactId}/revisions`,
    },
  };
}

export function createArtifactCatalogService(dependencies: {
  authorizer: Authorizer;
  artifacts: ArtifactCatalogRepository;
}) {
  async function authorizedArtifact(request: {
    installationId: string;
    actorId: string;
    artifactId: string;
    signal?: AbortSignal;
  }): Promise<StoredArtifact> {
    let stored: StoredArtifact | undefined;
    try {
      request.signal?.throwIfAborted();
      stored = await dependencies.artifacts.findArtifact(request.artifactId);
    } catch (error) {
      throw boundaryFailure('SERVICE_UNAVAILABLE', 'Artifact lookup failed.', error);
    }
    if (
      stored === undefined ||
      stored.artifactId !== request.artifactId ||
      stored.installationId !== request.installationId
    ) {
      throw new ArtifactNotFoundError();
    }
    await dependencies.authorizer.authorize(
      {
        installationId: request.installationId,
        workspaceId: stored.workspaceId,
        actorId: request.actorId,
        action: READ_REVISION_OPERATION,
      },
      request.signal,
    );
    request.signal?.throwIfAborted();
    return stored;
  }

  return {
    async getArtifact(request: {
      installationId: string;
      actorId: string;
      artifactId: string;
      signal?: AbortSignal;
    }): Promise<Artifact> {
      return storedArtifactToArtifact(await authorizedArtifact(request));
    },

    async listArtifacts(request: {
      installationId: string;
      workspaceId: string;
      actorId: string;
      limit: number;
      sort?: ArtifactSort;
      order?: ArtifactSortOrder;
      search?: string;
      kind?: ArtifactListKind;
      liveType?: LiveType;
      cursor?: string;
      signal?: AbortSignal;
    }): Promise<ArtifactPage> {
      const pageLimit = limit(request.limit);
      const sort = artifactSort(request.sort);
      const order = artifactSortOrder(request.order);
      const search = artifactSearch(request.search);
      const after = artifactCursor(
        request.cursor,
        sort,
        order,
        search,
        request.kind,
        request.liveType,
      );
      await dependencies.authorizer.authorize(
        {
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          actorId: request.actorId,
          action: READ_REVISION_OPERATION,
        },
        request.signal,
      );
      request.signal?.throwIfAborted();
      let page: {
        items: StoredArtifact[];
        next?: { timestamp: string; artifactId: string };
      };
      try {
        page = await dependencies.artifacts.listArtifacts({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          limit: pageLimit,
          sort,
          order,
          ...(search === undefined ? {} : { search }),
          ...(request.kind === undefined ? {} : { kind: request.kind }),
          ...(request.liveType === undefined ? {} : { liveType: request.liveType }),
          ...(after === undefined ? {} : { after }),
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Artifact listing failed.', error);
      }
      if (
        page.items.some(
          (item) =>
            item.installationId !== request.installationId ||
            item.workspaceId !== request.workspaceId,
        )
      ) {
        throw boundaryFailure(
          'SERVICE_UNAVAILABLE',
          'Artifact listing returned invalid scope.',
          new Error('Artifact catalog adapter crossed its requested scope.'),
        );
      }
      return {
        apiVersion: 'v1',
        items: page.items.map(storedArtifactToArtifact),
        nextCursor:
          page.next === undefined
            ? null
            : encodeCursor({
                kind: 'artifacts',
                sort,
                order,
                ...(search === undefined ? {} : { search }),
                artifactKind: request.kind,
                liveType: request.liveType,
                ...page.next,
              }),
      };
    },

    async listArtifactRevisions(request: {
      installationId: string;
      actorId: string;
      artifactId: string;
      limit: number;
      order?: ArtifactRevisionOrder;
      cursor?: string;
      signal?: AbortSignal;
    }): Promise<ArtifactRevisionPage> {
      const pageLimit = limit(request.limit);
      const order = revisionOrder(request.order);
      const cursorRevisionNumber = revisionCursor(request.cursor, order);
      const stored = await authorizedArtifact(request);
      let page: { items: StoredArtifactRevision[]; nextRevisionNumber?: number };
      try {
        page = await dependencies.artifacts.listArtifactRevisions({
          installationId: request.installationId,
          artifactId: request.artifactId,
          limit: pageLimit,
          order,
          ...(cursorRevisionNumber === undefined ? {} : { cursorRevisionNumber }),
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Artifact history lookup failed.', error);
      }
      return {
        apiVersion: 'v1',
        artifactId: stored.artifactId,
        workspaceId: stored.workspaceId,
        items: page.items.map(storedRevisionToArtifactRevision),
        nextCursor:
          page.nextRevisionNumber === undefined
            ? null
            : encodeCursor({
                kind: 'revisions',
                order,
                revisionNumber: page.nextRevisionNumber,
              }),
      };
    },
  };
}
