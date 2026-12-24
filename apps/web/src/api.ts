import {
  type CommentAnchor,
  type CommentPost,
  type CommentThread,
  type CommentThreadPage,
  type FolderEntry,
  type FolderTreePage,
  isCommentPost,
  isCommentThread,
  isFolderTreePage,
  isProtectedSessionAuthority,
  isPublicShareResolution,
  type ProtectedSessionAuthority,
} from '@shelf/contracts';
import {
  protectedSessionStorage,
  saveProtectedSessionAuthority,
  type ViewerShareReference,
} from './capability.js';
import { ContentCache, type ContentCacheKey } from './content-cache.js';
import {
  clearPersistedContent,
  forgetPersistedContent,
  persistentContentAvailable,
  readPersistedContent,
  schedulePersistContent,
} from './persistent-content.js';
import {
  protectedSessionRequest,
  publicResolveRequest,
  takePrefetchedResponse,
} from './share-requests.js';
import {
  type FileShareResolution,
  type FolderShareResolution,
  isFileShareResolution,
  isFolderShareResolution,
  shareRevisionAccess,
} from './share-types.js';
import { retryViewerRequest } from './viewer-retry.js';
import { dueViewerRenewal, trackViewerSession, viewerSessionToken } from './viewer-session.js';

const PROTECTED_ACTION = /^\/api\/v1\/public\/shares\/(shr_[A-Za-z0-9_-]{22})\/(content|tree)$/;
const PUBLIC_ACTION = /^\/api\/v1\/public\/links\/([A-Za-z0-9_-]{12})\/(content|tree)$/;
export const MAX_VIEWER_CACHED_BYTES = 16 * 1024 * 1024;
const viewerContentCache = new ContentCache({ maxBytes: MAX_VIEWER_CACHED_BYTES, maxEntries: 64 });

export type ViewerAuthority =
  | {
      readonly accessType: 'protected';
      readonly shareId: string;
      readonly sessionId: string;
      readonly token: string;
    }
  | { readonly accessType: 'public'; readonly publicCode: string };

export interface ViewerCommentContext {
  readonly resolution: FileShareResolution | FolderShareResolution;
  readonly authority: ViewerAuthority;
  readonly visitorToken?: string;
  readonly displayName?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface PublicFilePayload {
  readonly kind: 'file';
  readonly resolution: FileShareResolution;
  readonly authority: ViewerAuthority;
  readonly needsBytes: boolean;
  readonly previewUrl?: string;
  readonly rendererOrigin?: string;
}

export interface PublicFolderPayload {
  readonly kind: 'folder';
  readonly resolution: FolderShareResolution;
  readonly authority: ViewerAuthority;
  readonly rendererOrigin?: string;
}

export interface PublicLivePayload {
  readonly kind: 'live';
  readonly resolution: FolderShareResolution;
  readonly authority: ViewerAuthority;
  readonly liveType: NonNullable<FolderShareResolution['artifact']['liveType']>;
  readonly sealed: boolean;
  readonly snapshot?: Readonly<Record<string, unknown>>;
}

export type PublicSharePayload = PublicFilePayload | PublicFolderPayload | PublicLivePayload;

export type PublicShareFailure = 'terminal' | 'transient';

export interface ShelfServerError {
  readonly code: string;
  readonly message: string;
}

export class PublicShareUnavailableError extends Error {
  readonly failure: PublicShareFailure;
  readonly serverError: ShelfServerError | undefined;

  constructor(options: { failure?: PublicShareFailure; serverError?: ShelfServerError } = {}) {
    super('Public artifact unavailable');
    this.name = 'PublicShareUnavailableError';
    this.failure = options.failure ?? 'transient';
    this.serverError = options.serverError;
  }
}

/** The Latest share advanced while this viewer was composing a comment. */
export class ViewerCommentRevisionMismatchError extends Error {
  constructor() {
    super(
      'This file was updated while you were writing. Your draft is still here; reload the latest revision and re-anchor it before posting.',
    );
    this.name = 'ViewerCommentRevisionMismatchError';
  }
}

const anonymousRequest = (signal?: AbortSignal): RequestInit => ({
  cache: 'no-store',
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  ...(signal === undefined ? {} : { signal }),
});

function jsonPost(body: object, signal?: AbortSignal): RequestInit {
  return {
    ...anonymousRequest(signal),
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function anonymousFetch(input: string, init: RequestInit): Promise<Response> {
  const early = takePrefetchedResponse(input, init);
  if (early !== undefined) {
    try {
      return await adoptEarlyResponse(early, init.signal);
    } catch {
      // A failed early request costs nothing extra: send it now, as before.
      init.signal?.throwIfAborted();
    }
  }
  try {
    return await fetch(input, init);
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
    throw new PublicShareUnavailableError({ failure: 'transient' });
  }
}

function adoptEarlyResponse(
  early: Promise<Response>,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  if (signal === null || signal === undefined) return early;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    // oxlint-disable-next-line promise/prefer-catch -- The rejection handler must run only when the original promise rejects.
    void early.then(
      (response) => {
        signal.removeEventListener('abort', onAbort);
        resolve(response);

        return undefined;
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function envelopeRetryable(body: unknown): boolean | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const error = body.error;
  if (typeof error !== 'object' || error === null || !('retryable' in error)) return undefined;
  return typeof error.retryable === 'boolean' ? error.retryable : undefined;
}

function envelopeServerError(body: unknown): ShelfServerError | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const error = body.error;
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('code' in error) || !('message' in error)) return undefined;
  const { code, message } = error;
  return typeof code === 'string' && typeof message === 'string' ? { code, message } : undefined;
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    let errorBody: unknown;
    try {
      errorBody = await response.json();
    } catch {
      // Preserve the generic unavailable projection for non-JSON failures.
    }
    if (
      response.status === 400 &&
      typeof errorBody === 'object' &&
      errorBody !== null &&
      'error' in errorBody &&
      typeof errorBody.error === 'object' &&
      errorBody.error !== null &&
      'code' in errorBody.error &&
      errorBody.error.code === 'INVALID_REQUEST' &&
      'details' in errorBody.error &&
      Array.isArray(errorBody.error.details) &&
      errorBody.error.details.some(
        (detail: unknown) =>
          typeof detail === 'object' &&
          detail !== null &&
          'field' in detail &&
          detail.field === 'revisionId' &&
          'reason' in detail &&
          typeof detail.reason === 'string' &&
          detail.reason.includes('revision rendered by the shared link'),
      )
    ) {
      throw new ViewerCommentRevisionMismatchError();
    }
    const serverError = envelopeServerError(errorBody);
    throw new PublicShareUnavailableError({
      // Only Shelf's own refusal erases a visitor's link, never a proxy's 4xx or a server fault.
      failure:
        response.status < 500 && envelopeRetryable(errorBody) === false ? 'terminal' : 'transient',
      ...(serverError === undefined ? {} : { serverError }),
    });
  }
  try {
    return await response.json();
  } catch {
    throw new PublicShareUnavailableError({ failure: 'transient' });
  }
}

export interface PublicClientConfig {
  readonly rendererOrigin?: string;
}
let publicConfig: { value: PublicClientConfig; expiresAt: number } | undefined;

export function clearViewerCaches(): void {
  viewerContentCache.clear();
  publicConfig = undefined;
  void clearPersistedContent();
}

function viewerAccessScope(authority: ViewerAuthority): string {
  return authority.accessType === 'protected'
    ? `protected:${authority.shareId}:${authority.sessionId}`
    : `public:${authority.publicCode}`;
}

/**
 * Every caller resolved the share in this open before asking for bytes, so a device copy of
 * this immutable revision is safe to reuse. The download starts at once and races the device
 * lookup: a stored copy cancels it, a miss costs nothing, and stored bytes still render if the
 * network drops after the server confirmed access.
 */
function persistedLoader(
  key: ContentCacheKey,
  load: (signal: AbortSignal) => Promise<ArrayBuffer>,
): (signal: AbortSignal) => Promise<ArrayBuffer> {
  if (!persistentContentAvailable()) return load;
  return async (signal) => {
    const network = new AbortController();
    const forward = () => network.abort(signal.reason);
    signal.addEventListener('abort', forward, { once: true });
    try {
      const downloading = load(network.signal);
      const stored = readPersistedContent(key);
      // oxlint-disable-next-line promise/prefer-catch -- The rejection handler must run only when the original promise rejects.
      const fromNetwork = downloading.then(
        (bytes) => ({ bytes, downloaded: true }),
        async (error: unknown) => {
          const copy = signal.aborted ? undefined : await stored;
          if (copy === undefined) throw error;
          return { bytes: copy, downloaded: false };
        },
      );
      const fromDevice = stored.then((copy) =>
        copy === undefined ? fromNetwork : { bytes: copy, downloaded: false },
      );
      const winner = await Promise.race([fromNetwork, fromDevice]);
      signal.throwIfAborted();
      if (winner.downloaded) schedulePersistContent(key, winner.bytes);
      else {
        void fromNetwork.catch(() => undefined);
        network.abort();
      }
      return winner.bytes;
    } finally {
      signal.removeEventListener('abort', forward);
    }
  };
}

/** A share link the server reported gone takes its stored bytes with it. */
export function forgetViewerShareContent(reference: ViewerShareReference): void {
  void forgetPersistedContent(
    reference.accessType === 'protected'
      ? `protected:${reference.shareId}:`
      : `public:${reference.publicCode}`,
  );
}

/** The share document names the renderer origin, which saves a request on every open. */
function documentClientConfig(): PublicClientConfig | undefined {
  if (typeof document === 'undefined') return undefined;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="shelf-renderer-origin"]');
  if (meta === null) return undefined;
  const origin = meta.content;
  if (origin === '') return {};
  try {
    const url = new URL(origin);
    return url.origin === origin ? { rendererOrigin: origin } : undefined;
  } catch {
    return undefined;
  }
}

async function loadPublicClientConfigOnce(signal?: AbortSignal): Promise<PublicClientConfig> {
  if (publicConfig !== undefined && publicConfig.expiresAt > Date.now()) return publicConfig.value;
  const fromDocument = documentClientConfig();
  if (fromDocument !== undefined) return fromDocument;
  const response = await anonymousFetch('/api/v1/public/config', {
    ...anonymousRequest(signal),
    method: 'GET',
  });
  const value: unknown = await responseJson(response);
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).some(
      (key) =>
        ![
          'apiVersion',
          'rendererOrigin',
          'boardsEnabled',
          'sheetsEnabled',
          'tldrawLicenseKey',
        ].includes(key),
    ) ||
    !('apiVersion' in value) ||
    value.apiVersion !== 'v1' ||
    !('rendererOrigin' in value) ||
    (value.rendererOrigin !== null && typeof value.rendererOrigin !== 'string')
  ) {
    return {};
  }
  const config = value.rendererOrigin === null ? {} : { rendererOrigin: value.rendererOrigin };
  publicConfig = { value: config, expiresAt: Date.now() + 60_000 };
  return config;
}

async function establishProtectedSessionOnce(
  shareId: string,
  sessionId: string,
  authority: { readonly secret: string } | { readonly token: string },
  signal?: AbortSignal,
): Promise<ProtectedSessionAuthority> {
  const request = protectedSessionRequest(shareId, sessionId, authority, signal);
  const value = await responseJson(await anonymousFetch(request.url, request.init));
  if (
    !isProtectedSessionAuthority(value) ||
    value.shareId !== shareId ||
    value.sessionId !== sessionId ||
    (value.resolution !== undefined &&
      (value.resolution.accessType !== 'protected' || value.resolution.shareId !== shareId))
  ) {
    throw new PublicShareUnavailableError();
  }
  trackViewerSession(value, (token) => renewProtectedSession(shareId, sessionId, token));
  return value;
}

async function renewProtectedSession(
  shareId: string,
  sessionId: string,
  token: string,
): Promise<void> {
  const renewed = await establishProtectedSessionOnce(shareId, sessionId, { token });
  saveProtectedSessionAuthority(protectedSessionStorage(), renewed);
}

export function viewerShareActionUrl(
  resolution: FileShareResolution | FolderShareResolution,
  authority: ViewerAuthority,
  cursor?: string,
): string {
  const match =
    authority.accessType === 'protected'
      ? PROTECTED_ACTION.exec(resolution.action.path)
      : PUBLIC_ACTION.exec(resolution.action.path);
  const expectedKind = resolution.action.type;
  const expectedReference =
    authority.accessType === 'protected' ? authority.shareId : authority.publicCode;
  if (
    resolution.accessType !== authority.accessType ||
    match === null ||
    match[1] !== expectedReference ||
    match[2] !== expectedKind ||
    (authority.accessType === 'protected' && resolution.shareId !== authority.shareId) ||
    (authority.accessType === 'public' &&
      (resolution.accessType !== 'public' || resolution.publicCode !== authority.publicCode))
  ) {
    throw new PublicShareUnavailableError();
  }
  const query = new URLSearchParams();
  if (
    authority.accessType === 'public' &&
    (resolution.target.mode === 'pinned' || shareRevisionAccess(resolution) === 'shared-history')
  ) {
    query.set('revisionId', resolution.revision.revisionId);
  }
  if (cursor !== undefined) {
    query.set('limit', '100');
    query.set('cursor', cursor);
  }
  return query.size === 0 ? resolution.action.path : `${resolution.action.path}?${query}`;
}

function selectedRevisionId(
  resolution: FileShareResolution | FolderShareResolution,
): string | undefined {
  return resolution.target.mode === 'pinned' || shareRevisionAccess(resolution) === 'shared-history'
    ? resolution.revision.revisionId
    : undefined;
}

/**
 * Returns an inline preview URL with no bearer token or capability material.
 * Protected viewers establish the narrow HttpOnly cookie before this URL is used.
 */
export function viewerSharePreviewUrl(
  resolution: FileShareResolution | FolderShareResolution,
  authority: ViewerAuthority,
  path?: string,
): string {
  const action = viewerShareActionUrl(resolution, authority);
  const url = new URL(action, 'https://shelf.invalid');
  url.pathname += resolution.action.type === 'content' ? '/preview' : '/content/preview';
  const revisionId = selectedRevisionId(resolution);
  if (revisionId !== undefined) url.searchParams.set('revisionId', revisionId);
  if (resolution.action.type === 'content') return `${url.pathname}${url.search}`;
  if (path === undefined || path.length === 0) throw new PublicShareUnavailableError();
  if (resolution.artifact.kind === 'folder' && resolution.artifact.liveType !== undefined)
    url.searchParams.set('revisionId', resolution.revision.revisionId);
  url.searchParams.set('path', path);
  return `${url.pathname}${url.search}`;
}

export function viewerShareDownloadUrl(
  resolution: FileShareResolution | FolderShareResolution,
  authority: ViewerAuthority,
  path?: string,
): string {
  const action = viewerShareActionUrl(resolution, authority);
  if (resolution.action.type === 'content') return action;
  if (path === undefined || path.length === 0) throw new PublicShareUnavailableError();
  const url = new URL(action, 'https://shelf.invalid');
  url.pathname += '/content';
  url.searchParams.set('path', path);
  return `${url.pathname}${url.search}`;
}

async function resolveViewerShareOnce(
  reference: ViewerShareReference,
  authority: ViewerAuthority,
  signal?: AbortSignal,
  revisionId?: string,
): Promise<FileShareResolution | FolderShareResolution> {
  if (reference.accessType !== authority.accessType)
    throw new PublicShareUnavailableError({ failure: 'terminal' });
  const renewal = dueViewerRenewal();
  if (renewal !== undefined) await renewal;
  const request =
    reference.accessType === 'protected'
      ? {
          url: `/api/v1/public/shares/${encodeURIComponent(reference.shareId)}/resolve`,
          init: jsonPost(
            {
              token: viewerSessionToken(
                authority as Extract<ViewerAuthority, { accessType: 'protected' }>,
              ),
              ...(revisionId === undefined ? {} : { revisionId }),
            },
            signal,
          ),
        }
      : publicResolveRequest(reference.publicCode, revisionId, signal);
  const value = await responseJson(await anonymousFetch(request.url, request.init));
  if (!isPublicShareResolution(value)) throw new PublicShareUnavailableError();
  if (value.accessType !== authority.accessType) throw new PublicShareUnavailableError();
  if (isFileShareResolution(value) || isFolderShareResolution(value)) return value;
  throw new PublicShareUnavailableError();
}

// Cached bytes must come from the resolved revision, including target-only Latest links.
// The server rejects the request if Latest advanced; this does not grant historical access.
function cachedContentActionUrl(
  resolution: FileShareResolution | FolderShareResolution,
  authority: ViewerAuthority,
  cursor?: string,
): string {
  const action = viewerShareActionUrl(resolution, authority, cursor);
  if (authority.accessType === 'protected') return action;
  const url = new URL(action, 'https://shelf.invalid');
  url.searchParams.set('revisionId', resolution.revision.revisionId);
  return `${url.pathname}${url.search}`;
}

export function seedViewerInlineContent(
  resolution: FileShareResolution | FolderShareResolution,
  authority: ViewerAuthority,
): void {
  const inline = resolution.inlineContent;
  if (inline === undefined) return;
  let bytes: ArrayBuffer;
  let folderPath: string;
  if (inline.kind === 'file' && resolution.revision.kind === 'file') {
    bytes = Uint8Array.from(
      atob(inline.base64),
      (character) => character.codePointAt(0) ?? 0,
    ).buffer;
    folderPath = '';
  } else if (
    inline.kind === 'folder' &&
    inline.page.revisionId === resolution.revision.revisionId
  ) {
    bytes = new TextEncoder().encode(JSON.stringify(inline.page)).buffer;
    folderPath = '\0tree:';
  } else return;
  viewerContentCache.seed(
    {
      accessScope: viewerAccessScope(authority),
      revisionId: resolution.revision.revisionId,
      folderPath,
    },
    bytes,
  );
}

async function loadViewerFileBytesOnce(
  resolution: FileShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const url = cachedContentActionUrl(resolution, authority);
  const key = {
    accessScope: viewerAccessScope(authority),
    revisionId: resolution.revision.revisionId,
    folderPath: '',
  };
  return viewerContentCache.getOrLoad(
    key,
    persistedLoader(key, async (cacheSignal) => {
      const renewal = dueViewerRenewal();
      if (renewal !== undefined) await renewal;
      const init =
        authority.accessType === 'protected'
          ? jsonPost(
              {
                token: viewerSessionToken(authority),
                revisionId: resolution.revision.revisionId,
              },
              cacheSignal,
            )
          : { ...anonymousRequest(cacheSignal), method: 'GET' };
      const response = await anonymousFetch(url, init);
      if (!response.ok) await responseJson(response);
      return response.arrayBuffer();
    }),
    signal,
  );
}

async function loadViewerFolderPageOnce(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
  cursor?: string,
): Promise<FolderTreePage> {
  const url = cachedContentActionUrl(resolution, authority, cursor);
  const parsePage = (bytes: ArrayBuffer): FolderTreePage => {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isFolderTreePage(value) || value.revisionId !== resolution.revision.revisionId) {
      throw new PublicShareUnavailableError();
    }
    return value;
  };
  // NUL cannot occur in a folder path, keeping metadata separate from content.
  const key = {
    accessScope: viewerAccessScope(authority),
    revisionId: resolution.revision.revisionId,
    folderPath: `\0tree:${cursor ?? ''}`,
  };
  const bytes = await viewerContentCache.getOrLoad(
    key,
    persistedLoader(key, async (cacheSignal) => {
      const renewal = dueViewerRenewal();
      if (renewal !== undefined) await renewal;
      const init =
        authority.accessType === 'protected'
          ? jsonPost(
              {
                token: viewerSessionToken(authority),
                revisionId: resolution.revision.revisionId,
              },
              cacheSignal,
            )
          : { ...anonymousRequest(cacheSignal), method: 'GET' };
      // Retry transport and body failures, then validate the page once.
      const value = await retryViewerRequest(
        async () => responseJson(await anonymousFetch(url, init)),
        cacheSignal,
      );
      const data = new TextEncoder().encode(JSON.stringify(value)).buffer;
      parsePage(data);
      return data;
    }),
    signal,
  );
  return parsePage(bytes);
}

export async function loadViewerFolderEntries(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
  progress?: {
    readonly entries: readonly FolderEntry[];
    readonly cursor: string;
    readonly onEntries: (entries: readonly FolderEntry[]) => void;
  },
): Promise<readonly FolderEntry[]> {
  const entries: FolderEntry[] = [...(progress?.entries ?? [])];
  const visitedCursors = new Set<string>();
  let cursor: string | undefined = progress?.cursor;
  do {
    if (cursor !== undefined) visitedCursors.add(cursor);
    const value = await loadViewerFolderPage(resolution, authority, signal, cursor);
    entries.push(...value.items);
    cursor = value.nextCursor ?? undefined;
    if (entries.length > 2_000 || (cursor !== undefined && visitedCursors.has(cursor))) {
      throw new PublicShareUnavailableError();
    }
    progress?.onEntries([...entries]);
  } while (cursor !== undefined);
  return entries;
}

async function loadViewerFolderEntryBytesOnce(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  path: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  cachedContentActionUrl(resolution, authority);
  const key = {
    accessScope: viewerAccessScope(authority),
    revisionId: resolution.revision.revisionId,
    folderPath: path,
  };
  return viewerContentCache.getOrLoad(
    key,
    persistedLoader(key, async (cacheSignal) => {
      const renewal = dueViewerRenewal();
      if (renewal !== undefined) await renewal;
      const query = new URLSearchParams({ path });
      const revisionId = resolution.revision.revisionId;
      if (authority.accessType === 'public') {
        query.set('revisionId', revisionId);
      }
      const url =
        authority.accessType === 'protected'
          ? `/api/v1/public/shares/${encodeURIComponent(authority.shareId)}/tree/content?${query}`
          : `/api/v1/public/links/${encodeURIComponent(authority.publicCode)}/tree/content?${query}`;
      const init =
        authority.accessType === 'protected'
          ? jsonPost(
              {
                token: viewerSessionToken(authority),
                revisionId,
              },
              cacheSignal,
            )
          : { ...anonymousRequest(cacheSignal), method: 'GET' };
      const response = await anonymousFetch(url, init);
      if (!response.ok) await responseJson(response);
      return response.arrayBuffer();
    }),
    signal,
  );
}

function viewerCommentPrefix(authority: ViewerAuthority): string {
  return authority.accessType === 'protected'
    ? `/api/v1/public/shares/${encodeURIComponent(authority.shareId)}`
    : `/api/v1/public/links/${encodeURIComponent(authority.publicCode)}`;
}

async function viewerCommentInit(
  authority: ViewerAuthority,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  method: 'POST' | 'PATCH' = 'POST',
): Promise<RequestInit> {
  const renewal = dueViewerRenewal();
  if (renewal !== undefined) await renewal;
  return {
    ...jsonPost(
      authority.accessType === 'protected'
        ? { token: viewerSessionToken(authority), ...body }
        : body,
      signal,
    ),
    method,
  };
}

function commentFailureMessage(serverError: ShelfServerError | undefined): string {
  if (serverError === undefined) return 'Could not reach the discussion. Try again.';
  return serverError.code === 'SHARE_NOT_FOUND'
    ? 'This shared link or comment is unavailable.'
    : serverError.message;
}

/** A failed comment request says why; the file on screen stays available. */
async function commentRequest(url: string, init: RequestInit): Promise<unknown> {
  try {
    return await responseJson(await anonymousFetch(url, init));
  } catch (error) {
    if (!(error instanceof PublicShareUnavailableError)) throw error;
    throw new Error(commentFailureMessage(error.serverError), { cause: error });
  }
}

function requireCommentThread(value: unknown): CommentThread {
  if (!isCommentThread(value)) throw new PublicShareUnavailableError();
  return value;
}

function requireCommentPage(value: unknown): CommentThreadPage {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('items' in value) ||
    !Array.isArray(value.items) ||
    !value.items.every((item: unknown) => isCommentThread(item))
  ) {
    throw new PublicShareUnavailableError();
  }
  const nextCursor = 'nextCursor' in value ? value.nextCursor : undefined;
  if (typeof nextCursor !== 'string' && nextCursor !== null) {
    throw new PublicShareUnavailableError();
  }
  return { items: value.items as CommentThread[], nextCursor };
}

export async function loadViewerComments(
  context: ViewerCommentContext,
  signal?: AbortSignal,
): Promise<CommentThreadPage> {
  viewerShareActionUrl(context.resolution, context.authority);
  const currentRevisionId = context.resolution.revision.revisionId;
  const value = await commentRequest(
    `${viewerCommentPrefix(context.authority)}/comments/query`,
    await viewerCommentInit(
      context.authority,
      {
        ...(context.visitorToken === undefined ? {} : { visitorToken: context.visitorToken }),
        currentRevisionId,
        ...(context.cursor === undefined ? {} : { cursor: context.cursor }),
        ...(context.limit === undefined ? {} : { limit: context.limit }),
      },
      signal,
    ),
  );
  return requireCommentPage(value);
}

export async function createViewerCommentThread(
  context: ViewerCommentContext & {
    readonly anchor: CommentAnchor;
    readonly body: string;
  },
  signal?: AbortSignal,
): Promise<CommentThread> {
  viewerShareActionUrl(context.resolution, context.authority);
  if (context.visitorToken === undefined || context.displayName === undefined) {
    throw new PublicShareUnavailableError({ failure: 'terminal' });
  }
  const value = await commentRequest(
    `${viewerCommentPrefix(context.authority)}/comments/threads`,
    await viewerCommentInit(
      context.authority,
      {
        visitorToken: context.visitorToken,
        displayName: context.displayName,
        revisionId: context.anchor.revisionId,
        anchor: context.anchor,
        body: context.body,
      },
      signal,
    ),
  );
  return requireCommentThread(value);
}

export async function createViewerCommentReply(
  context: ViewerCommentContext & { readonly threadId: string; readonly body: string },
  signal?: AbortSignal,
): Promise<CommentPost> {
  viewerShareActionUrl(context.resolution, context.authority);
  if (context.visitorToken === undefined || context.displayName === undefined) {
    throw new PublicShareUnavailableError({ failure: 'terminal' });
  }
  const value = await commentRequest(
    `${viewerCommentPrefix(context.authority)}/comments/threads/${encodeURIComponent(context.threadId)}/replies`,
    await viewerCommentInit(
      context.authority,
      {
        visitorToken: context.visitorToken,
        displayName: context.displayName,
        body: context.body,
      },
      signal,
    ),
  );
  if (!isCommentPost(value)) throw new PublicShareUnavailableError();
  return value;
}

export async function updateViewerCommentThread(
  context: ViewerCommentContext & {
    readonly threadId: string;
    readonly status: 'resolve' | 'reopen';
  },
  signal?: AbortSignal,
): Promise<CommentThread> {
  viewerShareActionUrl(context.resolution, context.authority);
  if (context.visitorToken === undefined || context.displayName === undefined) {
    throw new PublicShareUnavailableError({ failure: 'terminal' });
  }
  const value = await commentRequest(
    `${viewerCommentPrefix(context.authority)}/comments/threads/${encodeURIComponent(context.threadId)}`,
    await viewerCommentInit(
      context.authority,
      {
        visitorToken: context.visitorToken,
        displayName: context.displayName,
        status: context.status,
      },
      signal,
      'PATCH',
    ),
  );
  return requireCommentThread(value);
}

export async function updateViewerCommentPost(
  context: ViewerCommentContext & {
    readonly postId: string;
    readonly action: 'edit' | 'delete';
    readonly body?: string;
  },
  signal?: AbortSignal,
): Promise<CommentPost> {
  viewerShareActionUrl(context.resolution, context.authority);
  if (context.visitorToken === undefined) {
    throw new PublicShareUnavailableError({ failure: 'terminal' });
  }
  const value = await commentRequest(
    `${viewerCommentPrefix(context.authority)}/comments/posts/${encodeURIComponent(context.postId)}`,
    await viewerCommentInit(
      context.authority,
      {
        visitorToken: context.visitorToken,
        ...(context.displayName === undefined ? {} : { displayName: context.displayName }),
        action: context.action,
        ...(context.action === 'edit' && context.body !== undefined ? { body: context.body } : {}),
      },
      signal,
      'PATCH',
    ),
  );
  if (!isCommentPost(value)) throw new PublicShareUnavailableError();
  return value;
}

export async function loadPublicClientConfig(signal?: AbortSignal): Promise<PublicClientConfig> {
  try {
    return await loadPublicClientConfigOnce(signal);
  } catch {
    return {};
  }
}

/** Start config speculatively, but retry only when the HTML/folder loader consumes it. */
export function prepareViewerRendererConfig(
  signal?: AbortSignal,
  prefetch = false,
): () => Promise<PublicClientConfig> {
  let initial = prefetch ? loadPublicClientConfigOnce(signal) : undefined;
  if (initial !== undefined) void initial.catch(() => undefined);
  return () =>
    retryViewerRequest((requestSignal) => {
      const pending = initial;
      initial = undefined;
      return pending ?? loadPublicClientConfigOnce(requestSignal);
    }, signal);
}

export function establishProtectedSession(
  shareId: string,
  sessionId: string,
  authority: { readonly secret: string } | { readonly token: string },
  signal?: AbortSignal,
): Promise<ProtectedSessionAuthority> {
  return retryViewerRequest(
    (requestSignal) => establishProtectedSessionOnce(shareId, sessionId, authority, requestSignal),
    signal,
  );
}

export function resolveViewerShare(
  reference: ViewerShareReference,
  authority: ViewerAuthority,
  signal?: AbortSignal,
  revisionId?: string,
): Promise<FileShareResolution | FolderShareResolution> {
  return retryViewerRequest(
    (requestSignal) => resolveViewerShareOnce(reference, authority, requestSignal, revisionId),
    signal,
  );
}

/** A failed update check leaves the open page alone, so it must not ask for a reload later. */
export function checkViewerShare(
  reference: ViewerShareReference,
  authority: ViewerAuthority,
  signal?: AbortSignal,
): Promise<FileShareResolution | FolderShareResolution> {
  return retryViewerRequest(
    (requestSignal) => resolveViewerShareOnce(reference, authority, requestSignal),
    signal,
    { recoverLater: false },
  );
}

export function loadViewerFileBytes(
  resolution: FileShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  return retryViewerRequest(
    (requestSignal) => loadViewerFileBytesOnce(resolution, authority, requestSignal),
    signal,
  );
}

export function loadViewerFolderPage(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
  cursor?: string,
): Promise<FolderTreePage> {
  return loadViewerFolderPageOnce(resolution, authority, signal, cursor);
}

export function loadViewerFolderEntryBytes(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  path: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  return retryViewerRequest(
    (requestSignal) => loadViewerFolderEntryBytesOnce(resolution, authority, path, requestSignal),
    signal,
  );
}

export function loadViewerSealedSheet(
  resolution: FolderShareResolution,
  authority: ViewerAuthority,
  signal?: AbortSignal,
): Promise<unknown> {
  viewerShareActionUrl(resolution, authority);
  const base =
    authority.accessType === 'protected'
      ? `/api/v1/public/shares/${encodeURIComponent(authority.shareId)}`
      : `/api/v1/public/shares/by-selector/${encodeURIComponent(authority.publicCode)}`;
  const query = new URLSearchParams({ revisionId: resolution.revision.revisionId });
  return retryViewerRequest(
    async (requestSignal) =>
      responseJson(
        await anonymousFetch(`${base}/live/sheet?${query}`, {
          ...anonymousRequest(requestSignal),
          credentials: authority.accessType === 'protected' ? 'same-origin' : 'omit',
        }),
      ),
    signal,
  );
}
