import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import {
  type LiveBinaryExportFormat,
  type Artifact,
  type ArtifactDefaultShares,
  type ArtifactDeletionResult,
  type ArtifactListKind,
  type ArtifactPage,
  type LiveType,
  type ArtifactPermanentDeletionResult,
  type ArtifactRecoveryResult,
  type ArtifactRetentionMode,
  type ArtifactRevisionPage,
  type CommentAnchor,
  type CommentPolicy,
  type CommentPost,
  type CommentSummary,
  type CommentThread,
  type FolderManifestInput,
  type FolderPublishResult,
  type FolderTreePage,
  isArtifact,
  isArtifactDefaultShares,
  isArtifactDeletionResult,
  isArtifactPage,
  isArtifactPermanentDeletionResult,
  isArtifactRecoveryResult,
  isArtifactRevisionPage,
  isCommentPost,
  isCommentThread,
  isErrorEnvelope,
  isFolderPublishResult,
  isFolderTreePage,
  isPublishResult,
  isRestoreResult,
  isRevisionComparison,
  isShareCreateInput,
  isShareCreateResult,
  isSharePage,
  isTrashEmptyResult,
  isTrashedArtifact,
  isTrashPage,
  type PublisherMetadata,
  type PublishResult,
  type RestoreResult,
  type RevisionComparison,
  type ShareCreateInput,
  type ShareCreateResult,
  type ShareManagementSummary,
  type SharePage,
  type TrashEmptyResult,
  type TrashedArtifact,
  type TrashPage,
} from '@shelf/contracts';
import type { Static, TSchema } from 'typebox';
import { Value } from 'typebox/value';

import type { RemoteContext } from './context.js';
import { mediaTypeForPath } from './media-type.js';
import { CliFailure, failure, redactEnvelope, remoteFailure, usageFailure } from './output.js';

export interface PublishFileOptions {
  installationUrl: string;
  workspaceId: string;
  filePath: string;
  idempotencyKey: string;
  artifactId?: string;
  token: string;
  publisherMetadata: PublisherMetadata;
  allowInsecureLoopback?: boolean;
}

export interface ShelfClientDependencies {
  fetch: typeof globalThis.fetch;
  openFileBlob: (path: string) => Promise<Blob>;
}

const defaultDependencies: ShelfClientDependencies = {
  fetch: globalThis.fetch,
  openFileBlob: (path) => openAsBlob(path, { type: mediaTypeForPath(path) }),
};

export interface ListArtifactsOptions {
  installationUrl: string;
  workspaceId: string;
  limit: number;
  sort: 'created' | 'updated';
  order: 'asc' | 'desc';
  search?: string;
  kind?: ArtifactListKind;
  liveType?: LiveType;
  cursor?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface GetArtifactOptions {
  installationUrl: string;
  artifactId: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ListArtifactRevisionsOptions extends GetArtifactOptions {
  limit: number;
  order: 'newest' | 'oldest';
  cursor?: string;
}

export interface RenameArtifactOptions extends GetArtifactOptions {
  name: string;
}

export interface SetArtifactRetentionOptions extends GetArtifactOptions {
  workspaceId: string;
  mode: ArtifactRetentionMode;
}

export interface ListTrashOptions {
  installationUrl: string;
  workspaceId: string;
  limit: number;
  search?: string;
  cursor?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export type DeleteArtifactOptions = GetArtifactOptions;
export interface PermanentlyDeleteArtifactOptions extends GetArtifactOptions {
  confirmation: string;
}
export interface EmptyTrashOptions {
  installationUrl: string;
  workspaceId: string;
  confirmation: string;
  token: string;
  allowInsecureLoopback?: boolean;
}
export interface RecoverArtifactOptions extends GetArtifactOptions {
  idempotencyKey: string;
}

export interface RestoreArtifactOptions extends GetArtifactOptions {
  workspaceId: string;
  sourceRevisionId: string;
  idempotencyKey: string;
}

export interface PublishFolderOptions {
  installationUrl: string;
  workspaceId: string;
  directoryPath: string;
  idempotencyKey: string;
  artifactId?: string;
  token: string;
  publisherMetadata: PublisherMetadata;
  manifest: FolderManifestInput;
  files: readonly { path: string; absolutePath: string }[];
  allowInsecureLoopback?: boolean;
}

export interface GetFolderTreeOptions {
  installationUrl: string;
  revisionId: string;
  limit: number;
  cursor?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface CompareRevisionsOptions {
  installationUrl: string;
  baseRevisionId: string;
  targetRevisionId: string;
  limit: number;
  cursor?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface DownloadRevisionContentOptions {
  installationUrl: string;
  revisionId: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface DownloadFolderEntryContentOptions extends DownloadRevisionContentOptions {
  path: string;
}

export interface ContentDownload<ByteCount extends number | null = number | null> {
  body: ReadableStream<Uint8Array>;
  byteCount: ByteCount;
  mediaType: string;
  entityTag: string | null;
}

export type RevisionContentDownload = ContentDownload<number>;

export interface CreateShareOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  input: ShareCreateInput;
  idempotencyKey: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ListSharesOptions {
  installationUrl: string;
  workspaceId: string;
  limit: number;
  cursor?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ResolveManagedShareOptions {
  installationUrl: string;
  workspaceId: string;
  shareId?: string;
  publicCode?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface EnsureArtifactDefaultSharesOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface RevokeShareOptions {
  installationUrl: string;
  workspaceId: string;
  shareId: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface SetShareCommentPolicyOptions {
  installationUrl: string;
  workspaceId: string;
  shareId: string;
  commentPolicy: CommentPolicy;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ListArtifactCommentsOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  revisionId?: string;
  cursor?: string;
  limit?: number;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ArtifactCommentMutationOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  threadId: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ReplyArtifactCommentOptions extends ArtifactCommentMutationOptions {
  body: string;
  displayName?: string;
  idempotencyKey: string;
}

export interface CreateArtifactCommentOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  shareId: string;
  anchor: CommentAnchor;
  body: string;
  displayName?: string;
  idempotencyKey: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface SummarizeArtifactCommentsOptions {
  installationUrl: string;
  workspaceId: string;
  artifactIds: readonly string[];
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ArtifactCommentPostMutationOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  postId: string;
  moderation: 'hide' | 'unhide';
  token: string;
  allowInsecureLoopback?: boolean;
}

export interface ArtifactCommentOwnPostMutationOptions {
  installationUrl: string;
  workspaceId: string;
  artifactId: string;
  postId: string;
  action: 'edit' | 'delete';
  body?: string;
  token: string;
  allowInsecureLoopback?: boolean;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
// One thread can hold 100 posts of 20,000 characters, about 12 MiB when JSON escapes each one.
const REVIEW_RESPONSE_BYTES = 32 * 1024 * 1024;

function isLoopback(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (match === null) return false;
  return Number(match[1]) === 127 && match.slice(1).every((octet) => Number(octet) <= 255);
}

function installationOrigin(raw: string, allowInsecureLoopback: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw usageFailure('The installation URL is invalid.');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw usageFailure(
      'The installation URL must not contain credentials, a query, or a fragment.',
    );
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw usageFailure('The installation URL must identify an origin without a path.');
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && allowInsecureLoopback && isLoopback(url.hostname)) return url;
  throw usageFailure(
    url.protocol === 'http:'
      ? 'HTTP is allowed only for loopback development with --allow-insecure-loopback.'
      : 'The installation URL must use HTTPS.',
  );
}

/** A proxy can answer 5xx after Shelf commits, so only a retry can learn the outcome. */
function invalidReply(response: Response, message: string): CliFailure {
  return response.status >= 500
    ? failure('SERVICE_UNAVAILABLE', 'Shelf is temporarily unavailable.', { retryable: true })
    : failure('INTERNAL_ERROR', message);
}

async function responseJson(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES,
  paged = false,
): Promise<unknown> {
  const tooLarge = () =>
    invalidReply(
      response,
      `The Shelf response exceeds ${maxBytes / (1024 * 1024)} MiB.${paged ? ' Use a lower --limit.' : ''}`,
    );
  try {
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null) {
      const parsedLength = Number(declaredLength);
      if (Number.isSafeInteger(parsedLength) && parsedLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw tooLarge();
      }
    }
    if (response.body === null) throw new Error('Response body is missing.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = '';
    try {
      while (true) {
        const item = await reader.read().catch(() => {
          throw failure('SERVICE_UNAVAILABLE', 'The connection to Shelf was interrupted.', {
            retryable: true,
          });
        });
        if (item.done) break;
        totalBytes += item.value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
        text += decoder.decode(item.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof CliFailure) throw error;
    throw invalidReply(response, 'Shelf returned an invalid JSON response.');
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function requestApiJson<T>(
  initialUrl: URL,
  options: {
    token: string;
    allowInsecureLoopback: boolean;
    method?: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
    body?: string;
    expectedStatus?: number;
    maxResponseBytes?: number;
    /** The command has a --limit flag that makes the response smaller. */
    paged?: boolean;
    idempotencyKey?: string;
    redactShareCapabilities?: boolean;
  },
  dependencies: Pick<ShelfClientDependencies, 'fetch'>,
  validate: (value: unknown) => value is T,
): Promise<T> {
  let url = initialUrl;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    let response: Response;
    try {
      response = await dependencies.fetch(url, {
        method: options.method ?? 'GET',
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${options.token}`,
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options.idempotencyKey === undefined
            ? {}
            : { 'idempotency-key': options.idempotencyKey }),
        },
        ...(options.body === undefined ? {} : { body: options.body }),
      });
    } catch {
      throw failure('SERVICE_UNAVAILABLE', 'Shelf could not be reached.', { retryable: true });
    }
    if (redirectStatuses.has(response.status)) {
      await cancelResponseBody(response);
      const location = response.headers.get('location');
      if (location === null) throw failure('INTERNAL_ERROR', 'Shelf returned an invalid redirect.');
      if (redirects === 5) throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
      const redirected = new URL(location, url);
      installationOrigin(redirected.origin, options.allowInsecureLoopback);
      if (redirected.origin !== url.origin) {
        throw failure('INTERNAL_ERROR', 'Shelf refused a cross-origin credential redirect.');
      }
      url = redirected;
      continue;
    }
    const succeeded = response.status === (options.expectedStatus ?? 200);
    const payload = await responseJson(
      response,
      succeeded ? options.maxResponseBytes : undefined,
      succeeded && options.paged,
    );
    if (succeeded) {
      if (!validate(payload)) throw failure('INTERNAL_ERROR', 'Shelf returned an invalid result.');
      return payload;
    }
    if (isErrorEnvelope(payload)) {
      if (options.redactShareCapabilities) {
        const redact = (value: string) =>
          value.replaceAll(
            /\/s\/shr_[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{32,128}/gu,
            '[REDACTED_SHARE_URL]',
          );
        throw remoteFailure({
          error: {
            ...payload.error,
            message: redact(payload.error.message),
            ...(payload.error.details === undefined
              ? {}
              : {
                  details: payload.error.details.map((detail) => ({
                    ...(detail.field === undefined ? {} : { field: redact(detail.field) }),
                    reason: redact(detail.reason),
                  })),
                }),
          },
        });
      }
      throw remoteFailure(payload);
    }
    throw invalidReply(response, 'Shelf returned an invalid error response.');
  }
  throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
}

export async function requestLiveArtifact<Schema extends TSchema>(
  context: RemoteContext,
  request: {
    path: string;
    method: 'GET' | 'POST' | 'PUT';
    body?: unknown;
    expectedStatus?: number;
    maxResponseBytes?: number;
  },
  response: Schema,
  fetch: typeof globalThis.fetch = defaultDependencies.fetch,
): Promise<Static<Schema>> {
  const allowInsecureLoopback = context.allowInsecureLoopback ?? false;
  const origin = installationOrigin(context.installationUrl, allowInsecureLoopback);
  try {
    return await requestApiJson(
      new URL(`/api/v1/live/artifacts${request.path}`, origin),
      {
        token: context.token,
        allowInsecureLoopback,
        method: request.method,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        ...(request.expectedStatus === undefined ? {} : { expectedStatus: request.expectedStatus }),
        ...(request.maxResponseBytes === undefined
          ? {}
          : { maxResponseBytes: request.maxResponseBytes }),
      },
      { fetch },
      (value): value is Static<Schema> => Value.Check(response, value),
    );
  } catch (error) {
    if (error instanceof CliFailure) {
      throw new CliFailure(redactEnvelope(error.envelope, context.token), error.exitCode);
    }
    throw error;
  }
}

export async function listArtifacts(
  options: ListArtifactsOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactPage> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts`,
    origin,
  );
  url.searchParams.set('limit', String(options.limit));
  url.searchParams.set('sort', options.sort);
  url.searchParams.set('order', options.order);
  if (options.kind !== undefined) url.searchParams.set('kind', options.kind);
  if (options.liveType !== undefined) url.searchParams.set('liveType', options.liveType);
  if (options.search !== undefined && options.search.length > 0) {
    url.searchParams.set('search', options.search);
  }
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isArtifactPage,
  );
}

export async function getArtifact(
  options: GetArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<Artifact> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/artifacts/${encodeURIComponent(options.artifactId)}`, origin);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isArtifact,
  );
}

export async function renameArtifact(
  options: RenameArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<Artifact> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/artifacts/${encodeURIComponent(options.artifactId)}`, origin);
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({ name: options.name }),
    },
    dependencies,
    isArtifact,
  );
}

export async function setArtifactRetention(
  options: SetArtifactRetentionOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<Artifact> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/retention`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({ mode: options.mode }),
    },
    dependencies,
    isArtifact,
  );
}

export async function listTrash(
  options: ListTrashOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<TrashPage> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/trash`,
    origin,
  );
  url.searchParams.set('limit', String(options.limit));
  if (options.search !== undefined && options.search.length > 0) {
    url.searchParams.set('search', options.search);
  }
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isTrashPage,
  );
}

export async function getTrashedArtifact(
  options: GetArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<TrashedArtifact> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/trash/${encodeURIComponent(options.artifactId)}`, origin);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isTrashedArtifact,
  );
}

export async function permanentlyDeleteArtifact(
  options: PermanentlyDeleteArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactPermanentDeletionResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/trash/${encodeURIComponent(options.artifactId)}`, origin);
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'DELETE',
      body: JSON.stringify({ confirmArtifactId: options.confirmation }),
    },
    dependencies,
    isArtifactPermanentDeletionResult,
  );
}

export async function emptyTrash(
  options: EmptyTrashOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<TrashEmptyResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/trash`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'DELETE',
      body: JSON.stringify({ confirmWorkspaceId: options.confirmation }),
    },
    dependencies,
    isTrashEmptyResult,
  );
}

export async function deleteArtifact(
  options: DeleteArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactDeletionResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/artifacts/${encodeURIComponent(options.artifactId)}`, origin);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback, method: 'DELETE' },
    dependencies,
    isArtifactDeletionResult,
  );
}

export async function recoverArtifact(
  options: RecoverArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactRecoveryResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/artifacts/${encodeURIComponent(options.artifactId)}/recovery`,
    origin,
  );
  const result = await requestApiJson<ArtifactRecoveryResult>(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      idempotencyKey: options.idempotencyKey,
      redactShareCapabilities: true,
    },
    dependencies,
    isArtifactRecoveryResult,
  );
  return {
    ...result,
    recoveryShare: withAbsoluteShareUrl(result.recoveryShare, origin),
  };
}

export async function restoreArtifact(
  options: RestoreArtifactOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<RestoreResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/restores`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      body: JSON.stringify({ sourceRevisionId: options.sourceRevisionId }),
      expectedStatus: 201,
      idempotencyKey: options.idempotencyKey,
    },
    dependencies,
    isRestoreResult,
  );
}

export async function listArtifactRevisions(
  options: ListArtifactRevisionsOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactRevisionPage> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/artifacts/${encodeURIComponent(options.artifactId)}/revisions`,
    origin,
  );
  url.searchParams.set('limit', String(options.limit));
  url.searchParams.set('order', options.order);
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  url.searchParams.set('includeLiveGroups', 'true');
  const page = await requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      maxResponseBytes: REVIEW_RESPONSE_BYTES,
      paged: true,
    },
    dependencies,
    isArtifactRevisionPage,
  );
  if (page.liveGroups?.length === 0 && !page.items.some(({ kind }) => kind === 'live')) {
    const { liveGroups: _emptyGroups, ...history } = page;
    return history;
  }
  return page;
}

export async function getFolderTree(
  options: GetFolderTreeOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<FolderTreePage> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(`/api/v1/revisions/${encodeURIComponent(options.revisionId)}/tree`, origin);
  url.searchParams.set('limit', String(options.limit));
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isFolderTreePage,
  );
}

export async function compareRevisions(
  options: CompareRevisionsOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<RevisionComparison> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/revisions/${encodeURIComponent(options.baseRevisionId)}/comparisons/${encodeURIComponent(options.targetRevisionId)}`,
    origin,
  );
  url.searchParams.set('limit', String(options.limit));
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  return requestApiJson(
    url,
    { token: options.token, allowInsecureLoopback },
    dependencies,
    isRevisionComparison,
  );
}

interface ContentStreamOptions {
  token: string;
  allowInsecureLoopback: boolean;
}

function requestContentStream(
  initial: URL,
  options: ContentStreamOptions & { allowUnknownLength: true },
  dependencies: Pick<ShelfClientDependencies, 'fetch'>,
): Promise<ContentDownload>;
function requestContentStream(
  initial: URL,
  options: ContentStreamOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'>,
): Promise<RevisionContentDownload>;
async function requestContentStream(
  initial: URL,
  options: ContentStreamOptions & { allowUnknownLength?: true },
  dependencies: Pick<ShelfClientDependencies, 'fetch'>,
): Promise<ContentDownload> {
  const allowInsecureLoopback = options.allowInsecureLoopback;
  let url = initial;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    let response: Response;
    try {
      response = await dependencies.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'application/octet-stream',
          // The file writer verifies the streamed bytes against Content-Length.
          'accept-encoding': 'identity',
          authorization: `Bearer ${options.token}`,
        },
      });
    } catch {
      throw failure('SERVICE_UNAVAILABLE', 'Shelf could not be reached.', { retryable: true });
    }
    if (redirectStatuses.has(response.status)) {
      await cancelResponseBody(response);
      const location = response.headers.get('location');
      if (location === null) throw failure('INTERNAL_ERROR', 'Shelf returned an invalid redirect.');
      if (redirects === 5) throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
      const redirected = new URL(location, url);
      installationOrigin(redirected.origin, allowInsecureLoopback);
      if (redirected.origin !== url.origin) {
        throw failure('INTERNAL_ERROR', 'Shelf refused a cross-origin credential redirect.');
      }
      url = redirected;
      continue;
    }
    if (response.status !== 200) {
      const payload = await responseJson(response);
      if (isErrorEnvelope(payload)) throw remoteFailure(payload);
      throw invalidReply(response, 'Shelf returned an invalid error response.');
    }
    const declaredLength = response.headers.get('content-length');
    const byteCount = declaredLength === null ? null : Number(declaredLength);
    const mediaType = response.headers.get('content-type');
    if (
      response.body === null ||
      (byteCount === null
        ? options.allowUnknownLength !== true
        : !Number.isSafeInteger(byteCount) || byteCount < 0) ||
      mediaType === null ||
      mediaType.length === 0
    ) {
      await cancelResponseBody(response);
      throw failure('INTERNAL_ERROR', 'Shelf returned invalid revision content metadata.');
    }
    return {
      body: response.body,
      byteCount,
      mediaType,
      entityTag: response.headers.get('etag'),
    };
  }
  throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
}

export async function downloadLiveExport(
  context: RemoteContext,
  artifactId: string,
  format: LiveBinaryExportFormat,
  fetch: typeof globalThis.fetch = defaultDependencies.fetch,
): Promise<ContentDownload> {
  const allowInsecureLoopback = context.allowInsecureLoopback ?? false;
  const origin = installationOrigin(context.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/live/artifacts/${encodeURIComponent(artifactId)}/export?format=${format}`,
    origin,
  );
  return requestContentStream(
    url,
    { token: context.token, allowInsecureLoopback, allowUnknownLength: true },
    { fetch },
  );
}

export async function downloadRevisionContent(
  options: DownloadRevisionContentOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<RevisionContentDownload> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  return requestContentStream(
    new URL(`/api/v1/revisions/${encodeURIComponent(options.revisionId)}/content`, origin),
    { token: options.token, allowInsecureLoopback },
    dependencies,
  );
}

export async function downloadFolderEntryContent(
  options: DownloadFolderEntryContentOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<RevisionContentDownload> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/revisions/${encodeURIComponent(options.revisionId)}/tree/content`,
    origin,
  );
  url.searchParams.set('path', options.path);
  return requestContentStream(url, { token: options.token, allowInsecureLoopback }, dependencies);
}

function withAbsoluteShareUrl<T extends { url: string }>(share: T, origin: URL): T {
  return { ...share, url: new URL(share.url, origin).href };
}

function isShareManagementSummary(value: unknown): value is ShareManagementSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const workspaceId = (value as Record<string, unknown>).workspaceId;
  if (typeof workspaceId !== 'string') return false;
  return isSharePage({ apiVersion: 'v1', workspaceId, items: [value], nextCursor: null });
}

function isCanonicalShareCreateResult(
  value: unknown,
  expected: { workspaceId: string; artifactId: string },
): value is ShareCreateResult {
  return (
    isShareCreateResult(value) &&
    value.workspaceId === expected.workspaceId &&
    value.artifactId === expected.artifactId &&
    (value.accessType === 'protected'
      ? value.url.startsWith(`/s/${value.shareId}#`)
      : value.url === `/s/${value.publicCode}`)
  );
}

export async function createShare(
  options: CreateShareOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ShareCreateResult> {
  if (!isShareCreateInput(options.input)) throw usageFailure('The share policy is invalid.');
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/shares`,
    origin,
  );
  const result = await requestApiJson<ShareCreateResult>(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      body: JSON.stringify(options.input),
      expectedStatus: 201,
      idempotencyKey: options.idempotencyKey,
      redactShareCapabilities: true,
    },
    dependencies,
    (value): value is ShareCreateResult =>
      isCanonicalShareCreateResult(value, {
        workspaceId: options.workspaceId,
        artifactId: options.artifactId,
      }),
  );
  return withAbsoluteShareUrl(result, origin);
}

export async function ensureArtifactDefaultShares(
  options: EnsureArtifactDefaultSharesOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ArtifactDefaultShares> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/shares/defaults`,
    origin,
  );
  const result = await requestApiJson<ArtifactDefaultShares>(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      expectedStatus: 200,
      redactShareCapabilities: true,
    },
    dependencies,
    (value): value is ArtifactDefaultShares =>
      isArtifactDefaultShares(value) &&
      value.workspaceId === options.workspaceId &&
      value.artifactId === options.artifactId,
  );
  return {
    ...result,
    protected: withAbsoluteShareUrl(result.protected, origin),
    public: withAbsoluteShareUrl(result.public, origin),
  };
}

export async function listShares(
  options: ListSharesOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<SharePage> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/shares`,
    origin,
  );
  url.searchParams.set('limit', String(options.limit));
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  const result = await requestApiJson<SharePage>(
    url,
    { token: options.token, allowInsecureLoopback, redactShareCapabilities: true },
    dependencies,
    (value): value is SharePage => isSharePage(value) && value.workspaceId === options.workspaceId,
  );
  return {
    ...result,
    items: result.items.map((share) => withAbsoluteShareUrl(share, origin)),
  };
}

export async function resolveManagedShare(
  options: ResolveManagedShareOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ShareManagementSummary> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/shares/resolve`,
    origin,
  );
  if (options.shareId !== undefined) url.searchParams.set('shareId', options.shareId);
  if (options.publicCode !== undefined) url.searchParams.set('publicCode', options.publicCode);
  const result = await requestApiJson<ShareManagementSummary>(
    url,
    { token: options.token, allowInsecureLoopback, redactShareCapabilities: true },
    dependencies,
    (value): value is ShareManagementSummary =>
      isShareManagementSummary(value) && value.workspaceId === options.workspaceId,
  );
  return withAbsoluteShareUrl(result, origin);
}

export async function revokeShare(
  options: RevokeShareOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ShareManagementSummary> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/shares/${encodeURIComponent(options.shareId)}`,
    origin,
  );
  const result = await requestApiJson<ShareManagementSummary>(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'DELETE',
      redactShareCapabilities: true,
    },
    dependencies,
    (value): value is ShareManagementSummary =>
      isShareManagementSummary(value) &&
      value.workspaceId === options.workspaceId &&
      value.shareId === options.shareId,
  );
  return withAbsoluteShareUrl(result, origin);
}

export async function setShareCommentPolicy(
  options: SetShareCommentPolicyOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<ShareManagementSummary> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/shares/${encodeURIComponent(options.shareId)}/comment-policy`,
    origin,
  );
  const result = await requestApiJson<ShareManagementSummary>(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({ commentPolicy: options.commentPolicy }),
      redactShareCapabilities: true,
    },
    dependencies,
    (value): value is ShareManagementSummary =>
      isShareManagementSummary(value) &&
      value.workspaceId === options.workspaceId &&
      value.shareId === options.shareId,
  );
  return withAbsoluteShareUrl(result, origin);
}

function isCommentPage(
  value: unknown,
): value is { items: CommentThread[]; nextCursor: string | null } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const items = (value as { items?: unknown }).items;
  const nextCursor = (value as { nextCursor?: unknown }).nextCursor;
  return (
    Array.isArray(items) &&
    items.every((item) => isCommentThread(item)) &&
    (typeof nextCursor === 'string' || nextCursor === null)
  );
}

function artifactCommentsUrl(
  origin: URL,
  workspaceId: string,
  artifactId: string,
  threadPath = '',
): URL {
  return new URL(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}/comments${threadPath}`,
    origin,
  );
}

export async function listArtifactComments(
  options: ListArtifactCommentsOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<{ items: CommentThread[]; nextCursor: string | null }> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = artifactCommentsUrl(origin, options.workspaceId, options.artifactId);
  if (options.revisionId !== undefined)
    url.searchParams.set('currentRevisionId', options.revisionId);
  if (options.cursor !== undefined) url.searchParams.set('cursor', options.cursor);
  if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit));
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      maxResponseBytes: REVIEW_RESPONSE_BYTES,
      paged: true,
    },
    dependencies,
    isCommentPage,
  );
}

export async function replyArtifactComment(
  options: ReplyArtifactCommentOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<CommentPost> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = artifactCommentsUrl(
    origin,
    options.workspaceId,
    options.artifactId,
    `/threads/${encodeURIComponent(options.threadId)}/replies`,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      body: JSON.stringify({
        body: options.body,
        ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
      }),
      expectedStatus: 201,
      idempotencyKey: options.idempotencyKey,
    },
    dependencies,
    isCommentPost,
  );
}

export async function createArtifactComment(
  options: CreateArtifactCommentOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<CommentThread> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = artifactCommentsUrl(origin, options.workspaceId, options.artifactId, '/threads');
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      body: JSON.stringify({
        shareId: options.shareId,
        anchor: options.anchor,
        body: options.body,
        ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
      }),
      expectedStatus: 201,
      idempotencyKey: options.idempotencyKey,
    },
    dependencies,
    isCommentThread,
  );
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isOptionalText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isCommentSummary(value: unknown): value is CommentSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.artifactId === 'string' &&
    isCount(record.participantCount) &&
    isCount(record.openThreadCount) &&
    isCount(record.openReplyCount) &&
    isOptionalText(record.latestActivityAt) &&
    isOptionalText(record.latestThreadId) &&
    Array.isArray(record.participants) &&
    record.participants.every((participant) => {
      if (typeof participant !== 'object' || participant === null) return false;
      const entry = participant as Record<string, unknown>;
      return (
        typeof entry.participantId === 'string' &&
        typeof entry.displayName === 'string' &&
        isCount(entry.threadCount) &&
        isCount(entry.replyCount) &&
        isOptionalText(entry.latestThreadId) &&
        isOptionalText(entry.latestActivityAt) &&
        Array.isArray(entry.recentThreads) &&
        entry.recentThreads.every(
          (thread) =>
            typeof thread === 'object' &&
            thread !== null &&
            typeof (thread as Record<string, unknown>).threadId === 'string' &&
            typeof (thread as Record<string, unknown>).latestActivityAt === 'string',
        )
      );
    })
  );
}

function isCommentSummaryPage(value: unknown): value is { items: CommentSummary[] } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const items = (value as { items?: unknown }).items;
  return Array.isArray(items) && items.every((item) => isCommentSummary(item));
}

export async function summarizeArtifactComments(
  options: SummarizeArtifactCommentsOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<{ items: CommentSummary[] }> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/comments/summaries`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'POST',
      body: JSON.stringify({ artifactIds: [...options.artifactIds] }),
      maxResponseBytes: REVIEW_RESPONSE_BYTES,
    },
    dependencies,
    isCommentSummaryPage,
  );
}

export async function setArtifactCommentStatus(
  options: ArtifactCommentMutationOptions & { status: 'resolve' | 'reopen' },
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<CommentThread> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = artifactCommentsUrl(
    origin,
    options.workspaceId,
    options.artifactId,
    `/threads/${encodeURIComponent(options.threadId)}`,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({ status: options.status }),
      maxResponseBytes: REVIEW_RESPONSE_BYTES,
    },
    dependencies,
    isCommentThread,
  );
}

export async function moderateArtifactCommentPost(
  options: ArtifactCommentPostMutationOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<CommentPost> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/comments/posts/${encodeURIComponent(options.postId)}`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({ moderation: options.moderation }),
    },
    dependencies,
    isCommentPost,
  );
}

export async function mutateOwnArtifactCommentPost(
  options: ArtifactCommentOwnPostMutationOptions,
  dependencies: Pick<ShelfClientDependencies, 'fetch'> = defaultDependencies,
): Promise<CommentPost> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  const url = new URL(
    `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/artifacts/${encodeURIComponent(options.artifactId)}/comments/posts/${encodeURIComponent(options.postId)}`,
    origin,
  );
  return requestApiJson(
    url,
    {
      token: options.token,
      allowInsecureLoopback,
      method: 'PATCH',
      body: JSON.stringify({
        action: options.action,
        ...(options.body === undefined ? {} : { body: options.body }),
      }),
    },
    dependencies,
    isCommentPost,
  );
}

function folderPublishUrl(origin: URL, workspaceId: string, artifactId?: string): URL {
  const workspacePath = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/folders`;
  return new URL(
    artifactId === undefined
      ? workspacePath
      : `${workspacePath}/${encodeURIComponent(artifactId)}/revisions`,
    origin,
  );
}

async function folderRequestBody(
  options: PublishFolderOptions,
  dependencies: ShelfClientDependencies,
): Promise<FormData> {
  const form = new FormData();
  if (Object.keys(options.publisherMetadata).length > 0) {
    form.append('publisherMetadata', JSON.stringify(options.publisherMetadata));
  }
  form.append('manifest', JSON.stringify(options.manifest));
  for (const file of options.files) {
    let blob: Blob;
    try {
      blob = await dependencies.openFileBlob(file.absolutePath);
    } catch {
      throw usageFailure(`A folder file cannot be read: ${file.path}`);
    }
    form.append('file', blob, file.path);
  }
  return form;
}

export async function publishFolder(
  options: PublishFolderOptions,
  dependencies: ShelfClientDependencies = defaultDependencies,
): Promise<FolderPublishResult> {
  const allowInsecureLoopback = options.allowInsecureLoopback ?? false;
  const origin = installationOrigin(options.installationUrl, allowInsecureLoopback);
  let url = folderPublishUrl(origin, options.workspaceId, options.artifactId);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const body = await folderRequestBody(options, dependencies);
    let response: Response;
    try {
      response = await dependencies.fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${options.token}`,
          'idempotency-key': options.idempotencyKey,
        },
        body,
      });
    } catch {
      throw failure('SERVICE_UNAVAILABLE', 'Shelf could not be reached.', { retryable: true });
    }
    if (redirectStatuses.has(response.status)) {
      await cancelResponseBody(response);
      const location = response.headers.get('location');
      if (location === null) throw failure('INTERNAL_ERROR', 'Shelf returned an invalid redirect.');
      if (redirects === 5) throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
      const redirected = new URL(location, url);
      installationOrigin(redirected.origin, allowInsecureLoopback);
      if (redirected.origin !== url.origin) {
        throw failure('INTERNAL_ERROR', 'Shelf refused a cross-origin credential redirect.');
      }
      url = redirected;
      continue;
    }
    const payload = await responseJson(response);
    if (response.status === 201) {
      if (!isFolderPublishResult(payload)) {
        throw failure('INTERNAL_ERROR', 'Shelf returned an invalid folder publish result.');
      }
      return payload;
    }
    if (isErrorEnvelope(payload)) throw remoteFailure(payload);
    throw invalidReply(response, 'Shelf returned an invalid error response.');
  }
  throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
}

function publishUrl(origin: URL, workspaceId: string, artifactId?: string): URL {
  const workspacePath = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`;
  return new URL(
    artifactId === undefined
      ? workspacePath
      : `${workspacePath}/${encodeURIComponent(artifactId)}/revisions`,
    origin,
  );
}

async function requestBody(options: PublishFileOptions, dependencies: ShelfClientDependencies) {
  let blob: Blob;
  try {
    blob = await dependencies.openFileBlob(options.filePath);
  } catch {
    throw usageFailure('The file cannot be read.');
  }
  const form = new FormData();
  if (Object.keys(options.publisherMetadata).length > 0) {
    form.append('publisherMetadata', JSON.stringify(options.publisherMetadata));
  }
  form.append('file', blob, basename(options.filePath));
  return form;
}

export async function publishFile(
  options: PublishFileOptions,
  dependencies: ShelfClientDependencies = defaultDependencies,
): Promise<PublishResult> {
  const origin = installationOrigin(
    options.installationUrl,
    options.allowInsecureLoopback ?? false,
  );
  let url = publishUrl(origin, options.workspaceId, options.artifactId);

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const body = await requestBody(options, dependencies);
    let response: Response;
    try {
      response = await dependencies.fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${options.token}`,
          'idempotency-key': options.idempotencyKey,
        },
        body,
      });
    } catch {
      throw failure('SERVICE_UNAVAILABLE', 'Shelf could not be reached.', { retryable: true });
    }

    if (redirectStatuses.has(response.status)) {
      await cancelResponseBody(response);
      const location = response.headers.get('location');
      if (location === null) throw failure('INTERNAL_ERROR', 'Shelf returned an invalid redirect.');
      if (redirects === 5) throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
      const redirected = new URL(location, url);
      installationOrigin(redirected.origin, options.allowInsecureLoopback ?? false);
      if (redirected.origin !== url.origin) {
        throw failure('INTERNAL_ERROR', 'Shelf refused a cross-origin credential redirect.');
      }
      url = redirected;
      continue;
    }

    const payload = await responseJson(response);
    if (response.status === 201) {
      if (!isPublishResult(payload)) {
        throw failure('INTERNAL_ERROR', 'Shelf returned an invalid publish result.');
      }
      return payload;
    }
    if (isErrorEnvelope(payload)) throw remoteFailure(payload);
    throw invalidReply(response, 'Shelf returned an invalid error response.');
  }
  throw failure('INTERNAL_ERROR', 'Shelf returned too many redirects.');
}
