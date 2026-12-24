import { createHash, randomBytes } from 'node:crypto';

import type {
  CommentAnchor,
  CommentAuthor,
  CommentPolicy,
  CommentPost,
  CommentSummary,
  CommentThread,
} from '@shelf/contracts';

import { boundaryFailure, ShelfCoreError } from '../errors.js';
import { IdempotencyConflictError } from '../publishing/publish.js';
import { shareLifecycleStatus } from '../shares/lifecycle.js';
import type { ShareRepository, StoredShare, StoredShareRevision } from '../shares/ports.js';
import {
  type CommentThreadListScope,
  commentCursorMatchesScope,
  decodeCommentThreadCursor,
  normalizeCommentPageLimit,
} from './pagination.js';
import type {
  CommentAbuseMetadata,
  CommentAuthority,
  CommentIdempotency,
  CommentRepository,
  CreateCommentReplyInput,
  CreateCommentThreadInput,
  StoredCommentPost,
  StoredCommentThread,
} from './ports.js';
import { CommentIdempotencyKeyUsedError, CommentResolvedThreadEditError } from './ports.js';

export const THREAD_COMMENT_POST_LIMIT = 100;

export class CommentThreadPostLimitError extends ShelfCoreError {
  constructor() {
    super('INVALID_REQUEST', 'A comment thread cannot contain more than 100 posts.', {
      retryable: false,
      details: [{ field: 'threadId', reason: 'threads are limited to 100 total posts' }],
    });
    this.name = 'CommentThreadPostLimitError';
  }
}

export const SHARE_COMMENT_POST_LIMIT = 100;

export class CommentSharePostLimitError extends ShelfCoreError {
  constructor() {
    super('INVALID_REQUEST', 'This share has reached its limit of 100 comments.', {
      retryable: false,
      details: [{ field: 'shareId', reason: 'shares are limited to 100 total comments' }],
    });
    this.name = 'CommentSharePostLimitError';
  }
}

const OPAQUE_VISITOR_KEY = /^[A-Za-z0-9_:-]{16,512}$/u;
const BODY_MAX = 20_000;
const PATH_MAX = 2_048;
const ABUSE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export function commentParticipantId(kind: 'visitor' | 'actor', key: string): string {
  return `pt_${createHash('sha256').update(`participant:v1:${kind}:${key}`).digest('base64url').slice(0, 22)}`;
}

export class InvalidCommentRequestError extends ShelfCoreError {
  constructor(details: Array<{ field: string; reason: string }>) {
    super('INVALID_REQUEST', 'The comment request is invalid.', { retryable: false, details });
    this.name = 'InvalidCommentRequestError';
  }
}

export class CommentWriteDisabledError extends ShelfCoreError {
  constructor() {
    super('INVALID_REQUEST', 'Comments are disabled for this share.', { retryable: false });
    this.name = 'CommentWriteDisabledError';
  }
}

export class CommentNotFoundError extends ShelfCoreError {
  constructor() {
    super('SHARE_NOT_FOUND', 'The requested comment was not found.', { retryable: false });
    this.name = 'CommentNotFoundError';
  }
}

function defaultClock(): Date {
  return new Date();
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString('base64url')}`;
}

function body(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > BODY_MAX) {
    throw new InvalidCommentRequestError([
      { field: 'body', reason: 'must contain 1-20000 non-whitespace characters' },
    ]);
  }
  return normalized;
}

function validateVisitorKey(authority: Extract<CommentAuthority, { kind: 'visitor' }>): void {
  if (!OPAQUE_VISITOR_KEY.test(authority.visitorKey)) {
    throw new InvalidCommentRequestError([
      { field: 'visitorKey', reason: 'must be a backend-generated visitor digest/key' },
    ]);
  }
}

function displayNameForVisitor(authority: Extract<CommentAuthority, { kind: 'visitor' }>): string {
  validateVisitorKey(authority);
  const displayName = authority.displayName?.trim() ?? '';
  if (displayName.length === 0 || displayName.length > 128) {
    throw new InvalidCommentRequestError([
      { field: 'displayName', reason: 'must contain 1-128 characters' },
    ]);
  }
  return displayName;
}

function validateVisitorMutationAuthority(
  authority: Extract<CommentAuthority, { kind: 'visitor' }>,
): void {
  validateVisitorKey(authority);
  if (authority.displayName !== undefined) displayNameForVisitor(authority);
}

function displayNameForModerator(
  authority: Extract<CommentAuthority, { kind: 'moderator' }>,
): string | undefined {
  if (authority.displayName === undefined) return undefined;
  const displayName = authority.displayName.trim();
  if (displayName.length === 0 || displayName.length > 128) {
    throw new InvalidCommentRequestError([
      { field: 'displayName', reason: 'must contain 1-128 characters' },
    ]);
  }
  return displayName;
}

function validateAnchor(anchor: CommentAnchor): void {
  if (
    anchor.path !== undefined &&
    (anchor.path.length > PATH_MAX || anchor.path.includes('\u0000'))
  ) {
    throw new InvalidCommentRequestError([{ field: 'anchor.path', reason: 'must be a safe path' }]);
  }
  if (anchor.path?.split('/').some((part) => part === '..')) {
    throw new InvalidCommentRequestError([
      { field: 'anchor.path', reason: 'must not escape the folder root' },
    ]);
  }
  if (
    anchor.quotedText !== undefined &&
    (anchor.quotedText.length === 0 || anchor.quotedText.length > 2048)
  ) {
    throw new InvalidCommentRequestError([
      { field: 'anchor.quotedText', reason: 'must contain 1-2048 characters' },
    ]);
  }
  if (anchor.contentHash !== undefined && anchor.contentHash.length > 255) {
    throw new InvalidCommentRequestError([
      { field: 'anchor.contentHash', reason: 'must contain at most 255 characters' },
    ]);
  }
  if (anchor.kind === 'file') {
    if (anchor.startLine !== undefined || anchor.endLine !== undefined) {
      throw new InvalidCommentRequestError([
        { field: 'anchor', reason: 'file anchors cannot include line ranges' },
      ]);
    }
    return;
  }
  if (
    !Number.isSafeInteger(anchor.startLine) ||
    !Number.isSafeInteger(anchor.endLine) ||
    (anchor.startLine as number) < 1 ||
    (anchor.endLine as number) < (anchor.startLine as number)
  ) {
    throw new InvalidCommentRequestError([
      { field: 'anchor', reason: 'range lines must be ordered positive integers' },
    ]);
  }
}

function abuseMetadata(
  value: CommentAbuseMetadata | undefined,
  now: Date,
): CommentAbuseMetadata | undefined {
  if (value === undefined) return undefined;
  for (const [field, candidate, max] of [
    ['rotatingIpHash', value.rotatingIpHash, 255],
    ['browser', value.browser, 128],
    ['operatingSystem', value.operatingSystem, 128],
  ] as const) {
    if (candidate !== undefined && (candidate.length === 0 || candidate.length > max)) {
      throw new InvalidCommentRequestError([
        { field: `abuse.${field}`, reason: `must contain 1-${max} characters` },
      ]);
    }
  }
  const expiry =
    value.expiresAt === undefined
      ? new Date(now.getTime() + ABUSE_RETENTION_MS)
      : new Date(value.expiresAt);
  if (!Number.isFinite(expiry.getTime())) {
    throw new InvalidCommentRequestError([
      { field: 'abuse.expiresAt', reason: 'must be a valid ISO instant' },
    ]);
  }
  if (expiry.getTime() <= now.getTime()) {
    throw new InvalidCommentRequestError([
      { field: 'abuse.expiresAt', reason: 'must be in the future' },
    ]);
  }
  const bounded = new Date(Math.min(expiry.getTime(), now.getTime() + ABUSE_RETENTION_MS));
  return { ...value, expiresAt: bounded.toISOString() };
}

function visibleTo(thread: StoredCommentThread, authority: CommentAuthority): boolean {
  if (authority.kind === 'moderator') return true;
  if (thread.visibility === 'shared') return true;
  return thread.starterVisitorKey === authority.visitorKey;
}

function outputPost(
  post: StoredCommentPost,
  authority: CommentAuthority,
  currentPolicy: CommentPolicy = 'off',
  resolvedAt: string | null = null,
): CommentPost {
  const author: CommentAuthor =
    post.author.kind === 'visitor'
      ? {
          kind: 'visitor',
          participantId: commentParticipantId(
            'visitor',
            post.visitorKey ?? post.author.displayName,
          ),
          displayName: post.author.displayName,
        }
      : {
          kind: 'actor',
          participantId: commentParticipantId('actor', post.actorId ?? post.author.actorId),
          actorId: post.author.actorId,
          ...(post.author.displayName === undefined
            ? {}
            : { displayName: post.author.displayName }),
        };
  return {
    postId: post.postId,
    threadId: post.threadId,
    body: post.deletedAt === null ? post.body : '[deleted]',
    author,
    permissions: {
      canEdit:
        post.deletedAt === null &&
        resolvedAt === null &&
        (authority.kind === 'moderator'
          ? post.actorId === authority.actorId
          : currentPolicy !== 'off' && post.visitorKey === authority.visitorKey),
      canDelete:
        post.deletedAt === null &&
        (authority.kind === 'moderator'
          ? post.actorId === authority.actorId
          : currentPolicy !== 'off' && post.visitorKey === authority.visitorKey),
      canModerate: authority.kind === 'moderator' && post.visitorKey !== null,
    },
    createdAt: post.createdAt,
    editedAt: post.editedAt,
    deletedAt: post.deletedAt,
    hiddenAt: post.hiddenAt,
  };
}

function authorKeys(
  authority: CommentAuthority,
): Pick<StoredCommentPost, 'visitorKey' | 'actorId'> {
  return authority.kind === 'visitor'
    ? { visitorKey: authority.visitorKey, actorId: null }
    : { visitorKey: null, actorId: authority.actorId };
}

function commentIdempotency(
  key: string | undefined,
  authority: CommentAuthority,
  request: readonly unknown[],
): CommentIdempotency | undefined {
  if (key === undefined) return undefined;
  const canonical = JSON.stringify([...request, authority.displayName?.trim() ?? null]);
  const digest = createHash('sha256').update(canonical).digest('hex');
  return { key, fingerprint: `comment-create-request/v1:sha256:${digest}` };
}

function canonicalAnchor(anchor: CommentAnchor): unknown[] {
  return [
    anchor.revisionId,
    anchor.kind,
    anchor.path ?? null,
    anchor.startLine ?? null,
    anchor.endLine ?? null,
    anchor.quotedText ?? null,
    anchor.contentHash ?? null,
  ];
}

function postForAuthority(
  authority: CommentAuthority,
  postId: string,
  commentBody: string,
  createdAt: string,
): Omit<StoredCommentPost, 'threadId'> {
  const moderatorDisplayName =
    authority.kind === 'moderator' ? displayNameForModerator(authority) : undefined;
  return {
    postId,
    body: commentBody,
    author:
      authority.kind === 'visitor'
        ? {
            kind: 'visitor',
            participantId: commentParticipantId('visitor', authority.visitorKey),
            displayName: displayNameForVisitor(authority),
          }
        : {
            kind: 'actor',
            participantId: commentParticipantId('actor', authority.actorId),
            actorId: authority.actorId,
            ...(moderatorDisplayName === undefined ? {} : { displayName: moderatorDisplayName }),
          },
    ...authorKeys(authority),
    createdAt,
    editedAt: null,
    deletedAt: null,
    hiddenAt: null,
  };
}

function outputThread(
  thread: StoredCommentThread,
  authority: CommentAuthority,
  share: StoredShare | undefined,
  now: Date,
  currentRevisionId?: string,
): CommentThread {
  const currentPolicy = share?.commentPolicy ?? 'off';
  const canReply =
    share !== undefined &&
    shareAcceptsComments(share, now) &&
    thread.resolvedAt === null &&
    thread.posts.length < THREAD_COMMENT_POST_LIMIT &&
    (authority.kind === 'moderator' || (currentPolicy !== 'off' && visibleTo(thread, authority)));
  const canResolve =
    thread.resolvedAt === null &&
    (authority.kind === 'moderator' ||
      (authority.kind === 'visitor' &&
        currentPolicy !== 'off' &&
        thread.starterVisitorKey === authority.visitorKey));
  const canReopen = authority.kind === 'moderator' && thread.resolvedAt !== null;
  return {
    threadId: thread.threadId,
    workspaceId: thread.workspaceId,
    artifactId: thread.artifactId,
    shareId: thread.shareId,
    revisionId: thread.revisionId,
    visibility: thread.visibility,
    anchor: thread.anchor,
    anchorStatus:
      currentRevisionId === undefined || currentRevisionId === thread.revisionId
        ? 'exact'
        : 'outdated',
    resolvedAt: thread.resolvedAt,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    permissions: {
      canReply,
      canResolve,
      canReopen,
    },
    posts: thread.posts
      .filter((post) => authority.kind === 'moderator' || post.hiddenAt === null)
      .map((post) => outputPost(post, authority, currentPolicy, thread.resolvedAt)),
  };
}

function scopedRevision(share: StoredShare, revision: StoredShareRevision): boolean {
  return (
    revision.installationId === share.installationId &&
    revision.workspaceId === share.workspaceId &&
    revision.artifactId === share.artifactId
  );
}

async function loadShare(
  dependencies: { shares: ShareRepository },
  shareId: string,
): Promise<StoredShare> {
  let share: StoredShare | undefined;
  try {
    share = await dependencies.shares.findShare(shareId);
  } catch (error) {
    throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment share lookup failed.', error);
  }
  if (share === undefined) throw new CommentNotFoundError();
  return share;
}

async function loadShareOptional(
  dependencies: { shares: ShareRepository },
  shareId: string,
): Promise<StoredShare | undefined> {
  try {
    return await dependencies.shares.findShare(shareId);
  } catch (error) {
    throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment share lookup failed.', error);
  }
}

/** A used-up session limit only refuses new sessions; admitted readers keep the discussion. */
export function shareAcceptsComments(share: StoredShare, now: Date): boolean {
  const status = shareLifecycleStatus(share, now);
  return status === 'active' || status === 'session-limit-reached';
}

async function ensureWriteShare(
  dependencies: { shares: ShareRepository },
  shareId: string,
  now: Date,
): Promise<StoredShare> {
  const share = await ensureOpenShare(dependencies, shareId, now);
  if ((share.commentPolicy ?? 'off') === 'off') throw new CommentWriteDisabledError();
  return share;
}

async function ensureOpenShare(
  dependencies: { shares: ShareRepository },
  shareId: string,
  now: Date,
): Promise<StoredShare> {
  const share = await loadShare(dependencies, shareId);
  if (!shareAcceptsComments(share, now)) throw new CommentNotFoundError();
  return share;
}

export function createCommentService(dependencies: {
  comments: CommentRepository;
  shares: ShareRepository;
  clock?: () => Date;
  generateThreadId?: () => string;
  generatePostId?: () => string;
}) {
  const clock = dependencies.clock ?? defaultClock;
  const generateThreadId = dependencies.generateThreadId ?? (() => id('thd'));
  const generatePostId = dependencies.generatePostId ?? (() => id('pst'));

  async function prepareVisitor(
    authority: CommentAuthority,
    installationId: string,
    now: string,
  ): Promise<void> {
    if (authority.kind === 'visitor') {
      const displayName = displayNameForVisitor(authority);
      try {
        await dependencies.comments.upsertVisitor({
          installationId,
          visitorKey: authority.visitorKey,
          displayName,
          now,
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment visitor persistence failed.', error);
      }
    }
  }

  async function findReplay(
    request: { installationId: string; workspaceId: string; authority: CommentAuthority },
    idempotency: CommentIdempotency | undefined,
  ): Promise<StoredCommentPost | undefined> {
    if (idempotency === undefined) return undefined;
    let found: Awaited<ReturnType<CommentRepository['findIdempotentPost']>>;
    try {
      found = await dependencies.comments.findIdempotentPost({
        installationId: request.installationId,
        workspaceId: request.workspaceId,
        author: authorKeys(request.authority),
        key: idempotency.key,
      });
    } catch (error) {
      throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment idempotency lookup failed.', error);
    }
    if (found === undefined) return undefined;
    if (found.fingerprint !== idempotency.fingerprint) throw new IdempotencyConflictError();
    return found.post;
  }

  /** A concurrent duplicate can commit after the first replay lookup, so look again. */
  async function createOrReplay<T>(
    create: () => Promise<T>,
    replay: () => Promise<T | undefined>,
  ): Promise<T> {
    try {
      return await create();
    } catch (error) {
      if (!(error instanceof CommentIdempotencyKeyUsedError)) throw error;
      const replayed = await replay();
      if (replayed === undefined) throw error;
      return replayed;
    }
  }

  async function checkRevision(share: StoredShare, revisionId: string): Promise<void> {
    let revision: StoredShareRevision | undefined;
    try {
      revision = await dependencies.shares.findRevisionForShare(revisionId);
    } catch (error) {
      throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment revision lookup failed.', error);
    }
    if (
      revision === undefined ||
      revision.revision.revisionId !== revisionId ||
      !scopedRevision(share, revision)
    ) {
      throw new InvalidCommentRequestError([
        { field: 'revisionId', reason: 'must belong to the share artifact and tenant' },
      ]);
    }
  }

  return {
    async createThread(request: {
      installationId: string;
      workspaceId: string;
      shareId: string;
      revisionId: string;
      anchor: CommentAnchor;
      authority: CommentAuthority;
      body: string;
      idempotencyKey?: string;
      abuse?: CreateCommentThreadInput['abuse'];
    }): Promise<CommentThread> {
      const normalizedBody = body(request.body);
      if (request.authority.kind === 'visitor') displayNameForVisitor(request.authority);
      const now = clock().toISOString();
      const share = await ensureOpenShare(dependencies, request.shareId, new Date(now));
      if (
        share.installationId !== request.installationId ||
        share.workspaceId !== request.workspaceId
      ) {
        throw new CommentNotFoundError();
      }
      const idempotency = commentIdempotency(request.idempotencyKey, request.authority, [
        'thread',
        request.shareId,
        request.revisionId,
        canonicalAnchor(request.anchor),
        normalizedBody,
      ]);
      const replay = async () => {
        const replayed = await findReplay(request, idempotency);
        return replayed === undefined
          ? undefined
          : dependencies.comments.findThread({
              installationId: request.installationId,
              workspaceId: request.workspaceId,
              threadId: replayed.threadId,
            });
      };
      let existing: StoredCommentThread | undefined;
      try {
        existing = await replay();
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread lookup failed.', error);
      }
      if (existing !== undefined) {
        return outputThread(existing, request.authority, share, new Date(now));
      }
      if ((share.commentPolicy ?? 'off') === 'off') throw new CommentWriteDisabledError();
      validateAnchor(request.anchor);
      await checkRevision(share, request.revisionId);
      const post = postForAuthority(request.authority, generatePostId(), normalizedBody, now);
      let created: StoredCommentThread;
      try {
        const input: CreateCommentThreadInput = {
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          artifactId: share.artifactId,
          shareId: share.shareId,
          threadId: generateThreadId(),
          revisionId: request.revisionId,
          visibility: share.commentPolicy === 'shared' ? 'shared' : 'private',
          anchor: request.anchor,
          post,
          ...(idempotency === undefined ? {} : { idempotency }),
          ...(request.abuse === undefined
            ? {}
            : { abuse: abuseMetadata(request.abuse, new Date(now)) as CommentAbuseMetadata }),
        };
        created = await createOrReplay(() => dependencies.comments.createThread(input), replay);
      } catch (error) {
        if (error instanceof CommentThreadPostLimitError) throw error;
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread persistence failed.', error);
      }
      return outputThread(created, request.authority, share, new Date(now));
    },

    async createReply(request: {
      installationId: string;
      workspaceId: string;
      threadId: string;
      shareId?: string;
      authority: CommentAuthority;
      body: string;
      idempotencyKey?: string;
      abuse?: CreateCommentReplyInput['abuse'];
    }): Promise<CommentPost> {
      const normalizedBody = body(request.body);
      if (request.authority.kind === 'visitor') displayNameForVisitor(request.authority);
      let thread: StoredCommentThread | undefined;
      try {
        thread = await dependencies.comments.findThread(request);
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread lookup failed.', error);
      }
      if (thread === undefined) throw new CommentNotFoundError();
      if (request.authority.kind === 'visitor' && request.shareId === undefined) {
        throw new InvalidCommentRequestError([
          { field: 'shareId', reason: 'is required for visitor writes' },
        ]);
      }
      if (request.shareId !== undefined && request.shareId !== thread.shareId) {
        throw new CommentNotFoundError();
      }
      const share = await ensureOpenShare(dependencies, thread.shareId, clock());
      if (
        share.installationId !== request.installationId ||
        share.workspaceId !== request.workspaceId ||
        !visibleTo(thread, request.authority)
      ) {
        throw new CommentNotFoundError();
      }
      const idempotency = commentIdempotency(request.idempotencyKey, request.authority, [
        'reply',
        thread.threadId,
        normalizedBody,
      ]);
      const replay = () => findReplay(request, idempotency);
      const existing = await replay();
      if (existing !== undefined) {
        if (request.authority.kind === 'visitor' && existing.hiddenAt !== null) {
          throw new CommentNotFoundError();
        }
        return outputPost(
          existing,
          request.authority,
          share.commentPolicy ?? 'off',
          thread.resolvedAt,
        );
      }
      if (thread.resolvedAt !== null) {
        throw new InvalidCommentRequestError([
          { field: 'threadId', reason: 'resolved threads must be reopened before replying' },
        ]);
      }
      if (request.authority.kind === 'visitor' && (share.commentPolicy ?? 'off') === 'off') {
        throw new CommentWriteDisabledError();
      }
      const now = clock().toISOString();
      const post = postForAuthority(request.authority, generatePostId(), normalizedBody, now);
      let created: StoredCommentPost;
      try {
        const input: CreateCommentReplyInput = {
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          threadId: thread.threadId,
          post,
          ...(idempotency === undefined ? {} : { idempotency }),
          ...(request.abuse === undefined
            ? {}
            : { abuse: abuseMetadata(request.abuse, new Date(now)) as CommentAbuseMetadata }),
        };
        created = await createOrReplay(() => dependencies.comments.createReply(input), replay);
      } catch (error) {
        if (error instanceof CommentThreadPostLimitError) throw error;
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment reply persistence failed.', error);
      }
      return outputPost(created, request.authority, share.commentPolicy ?? 'off');
    },

    async listThreads(request: {
      installationId: string;
      workspaceId: string;
      shareId: string;
      authority: CommentAuthority;
      currentRevisionId?: string;
      cursor?: string;
      limit?: number;
    }): Promise<{ items: CommentThread[]; nextCursor: string | null }> {
      const share = await loadShare(dependencies, request.shareId);
      const now = clock();
      if (
        share.installationId !== request.installationId ||
        share.workspaceId !== request.workspaceId ||
        !shareAcceptsComments(share, now)
      ) {
        throw new CommentNotFoundError();
      }
      if (request.authority.kind === 'visitor') validateVisitorKey(request.authority);
      const scope: CommentThreadListScope = {
        kind: 'share',
        installationId: request.installationId,
        workspaceId: request.workspaceId,
        shareId: request.shareId,
      };
      const cursor =
        request.cursor === undefined ? undefined : decodeCommentThreadCursor(request.cursor);
      if (
        request.cursor !== undefined &&
        (cursor === undefined || !commentCursorMatchesScope(cursor, scope))
      ) {
        throw new InvalidCommentRequestError([
          { field: 'cursor', reason: 'is invalid for this share' },
        ]);
      }
      const limit = normalizeCommentPageLimit(request.limit);
      let page: Awaited<ReturnType<CommentRepository['listThreads']>>;
      try {
        page = await dependencies.comments.listThreads({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          shareId: request.shareId,
          limit,
          scope,
          ...(cursor === undefined ? {} : { cursor }),
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread listing failed.', error);
      }
      return {
        items: page.items
          .filter((thread) => visibleTo(thread, request.authority))
          .map((thread) =>
            outputThread(thread, request.authority, share, now, request.currentRevisionId),
          ),
        nextCursor: page.nextCursor,
      };
    },

    async listArtifactThreads(request: {
      installationId: string;
      workspaceId: string;
      artifactId: string;
      authority: CommentAuthority;
      currentRevisionId?: string;
      cursor?: string;
      limit?: number;
    }): Promise<{ items: CommentThread[]; nextCursor: string | null }> {
      if (request.authority.kind !== 'moderator') {
        throw new CommentNotFoundError();
      }
      const scope: CommentThreadListScope = {
        kind: 'artifact',
        installationId: request.installationId,
        workspaceId: request.workspaceId,
        artifactId: request.artifactId,
      };
      const cursor =
        request.cursor === undefined ? undefined : decodeCommentThreadCursor(request.cursor);
      if (
        request.cursor !== undefined &&
        (cursor === undefined || !commentCursorMatchesScope(cursor, scope))
      ) {
        throw new InvalidCommentRequestError([
          { field: 'cursor', reason: 'is invalid for this artifact' },
        ]);
      }
      const limit = normalizeCommentPageLimit(request.limit);
      let page: Awaited<ReturnType<CommentRepository['listArtifactThreads']>>;
      try {
        page = await dependencies.comments.listArtifactThreads({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          artifactId: request.artifactId,
          limit,
          scope,
          ...(cursor === undefined ? {} : { cursor }),
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Artifact comment listing failed.', error);
      }
      const shareIds = [...new Set(page.items.map((thread) => thread.shareId))];
      let shares: Array<readonly [string, StoredShare | undefined]>;
      try {
        if (dependencies.shares.findSharesByIds !== undefined) {
          const found = await dependencies.shares.findSharesByIds({
            installationId: request.installationId,
            workspaceId: request.workspaceId,
            shareIds,
          });
          if (
            found.some(
              (share) =>
                share.installationId !== request.installationId ||
                share.workspaceId !== request.workspaceId ||
                !shareIds.includes(share.shareId),
            )
          ) {
            throw new Error('Share repository crossed the requested tenant or share scope.');
          }
          const byId = new Map(found.map((share) => [share.shareId, share]));
          shares = shareIds.map((shareId) => [shareId, byId.get(shareId)] as const);
        } else {
          shares = await Promise.all(
            shareIds.map(
              async (shareId) => [shareId, await loadShareOptional(dependencies, shareId)] as const,
            ),
          );
        }
      } catch (error) {
        throw boundaryFailure(
          'SERVICE_UNAVAILABLE',
          'Artifact comment share lookup failed.',
          error,
        );
      }
      if (
        shares.some(
          ([, share]) =>
            share !== undefined &&
            (share.installationId !== request.installationId ||
              share.workspaceId !== request.workspaceId),
        )
      ) {
        throw boundaryFailure(
          'SERVICE_UNAVAILABLE',
          'Artifact comment share lookup returned invalid scope.',
          new Error('Share repository crossed the requested tenant scope.'),
        );
      }
      const shareById = new Map(shares);
      const now = clock();
      return {
        items: page.items.map((thread) =>
          outputThread(
            thread,
            request.authority,
            shareById.get(thread.shareId),
            now,
            request.currentRevisionId,
          ),
        ),
        nextCursor: page.nextCursor,
      };
    },

    async resolveThread(request: {
      installationId: string;
      workspaceId: string;
      threadId: string;
      authority: CommentAuthority;
      shareId?: string;
      reopen?: boolean;
    }): Promise<CommentThread> {
      if (request.authority.kind === 'visitor') validateVisitorMutationAuthority(request.authority);
      let thread: StoredCommentThread | undefined;
      try {
        thread = await dependencies.comments.findThread(request);
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread lookup failed.', error);
      }
      if (thread === undefined || !visibleTo(thread, request.authority)) {
        throw new CommentNotFoundError();
      }
      if (request.authority.kind === 'visitor' && request.shareId === undefined) {
        throw new InvalidCommentRequestError([
          { field: 'shareId', reason: 'is required for visitor writes' },
        ]);
      }
      if (request.shareId !== undefined && request.shareId !== thread.shareId) {
        throw new CommentNotFoundError();
      }
      const share =
        request.authority.kind === 'visitor'
          ? await ensureWriteShare(dependencies, thread.shareId, clock())
          : await loadShare(dependencies, thread.shareId);
      if (
        share.installationId !== request.installationId ||
        share.workspaceId !== request.workspaceId
      ) {
        throw new CommentNotFoundError();
      }
      if (request.reopen && request.authority.kind !== 'moderator') {
        throw new InvalidCommentRequestError([
          { field: 'authority', reason: 'moderators may reopen' },
        ]);
      }
      if (
        !request.reopen &&
        request.authority.kind === 'visitor' &&
        thread.starterVisitorKey !== request.authority.visitorKey
      ) {
        throw new CommentNotFoundError();
      }
      if (request.authority.kind === 'visitor' && request.authority.displayName !== undefined) {
        await prepareVisitor(request.authority, request.installationId, clock().toISOString());
      }
      const now = clock().toISOString();
      let resolved: StoredCommentThread | undefined;
      try {
        resolved = await dependencies.comments.setThreadResolved({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          threadId: request.threadId,
          resolvedAt: request.reopen ? null : now,
          resolvedByActorId:
            request.authority.kind === 'moderator' ? request.authority.actorId : null,
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread update failed.', error);
      }
      if (resolved === undefined) throw new CommentNotFoundError();
      return outputThread(resolved, request.authority, share, new Date(now));
    },

    async editPost(request: {
      installationId: string;
      workspaceId: string;
      postId: string;
      authority: CommentAuthority;
      shareId?: string;
      body: string;
    }): Promise<CommentPost> {
      const normalizedBody = body(request.body);
      let share: StoredShare | undefined;
      let context: Awaited<ReturnType<CommentRepository['findPostContext']>>;
      if (request.authority.kind === 'visitor') {
        validateVisitorMutationAuthority(request.authority);
        if (request.shareId === undefined) {
          throw new InvalidCommentRequestError([
            { field: 'shareId', reason: 'is required for visitor writes' },
          ]);
        }
        try {
          context = await dependencies.comments.findPostContext({
            installationId: request.installationId,
            workspaceId: request.workspaceId,
            postId: request.postId,
          });
        } catch (error) {
          throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post lookup failed.', error);
        }
        if (context === undefined) throw new CommentNotFoundError();
        if (
          request.shareId !== context.shareId ||
          context.post.visitorKey !== request.authority.visitorKey
        )
          throw new CommentNotFoundError();
        share = await ensureWriteShare(dependencies, context.shareId, clock());
        if (
          share.installationId !== request.installationId ||
          share.workspaceId !== request.workspaceId
        )
          throw new CommentNotFoundError();
        if (request.authority.displayName !== undefined) {
          await prepareVisitor(request.authority, request.installationId, clock().toISOString());
        }
      } else {
        try {
          context = await dependencies.comments.findPostContext({
            installationId: request.installationId,
            workspaceId: request.workspaceId,
            postId: request.postId,
          });
        } catch (error) {
          throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post lookup failed.', error);
        }
      }
      if (context === undefined) throw new CommentNotFoundError();
      if (
        request.authority.kind === 'moderator' &&
        context.post.actorId !== request.authority.actorId
      ) {
        throw new CommentNotFoundError();
      }
      let thread: StoredCommentThread | undefined;
      try {
        thread = await dependencies.comments.findThread({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          threadId: context.post.threadId,
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment thread lookup failed.', error);
      }
      if (thread !== undefined && thread.resolvedAt !== null) {
        throw new InvalidCommentRequestError([
          { field: 'postId', reason: 'resolved threads cannot edit posts' },
        ]);
      }
      let updated: StoredCommentPost | undefined;
      try {
        updated = await dependencies.comments.editPost({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          postId: request.postId,
          body: normalizedBody,
          editedAt: clock().toISOString(),
        });
      } catch (error) {
        if (error instanceof CommentResolvedThreadEditError) {
          throw new InvalidCommentRequestError([
            { field: 'postId', reason: 'resolved threads cannot edit posts' },
          ]);
        }
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post update failed.', error);
      }
      if (updated === undefined) throw new CommentNotFoundError();
      return outputPost(updated, request.authority, share?.commentPolicy ?? 'off');
    },

    async deletePost(request: {
      installationId: string;
      workspaceId: string;
      postId: string;
      authority: CommentAuthority;
      shareId?: string;
    }): Promise<CommentPost> {
      let share: StoredShare | undefined;
      let context: Awaited<ReturnType<CommentRepository['findPostContext']>>;
      if (request.authority.kind === 'visitor') {
        validateVisitorMutationAuthority(request.authority);
        if (request.shareId === undefined) {
          throw new InvalidCommentRequestError([
            { field: 'shareId', reason: 'is required for visitor writes' },
          ]);
        }
        try {
          context = await dependencies.comments.findPostContext({
            installationId: request.installationId,
            workspaceId: request.workspaceId,
            postId: request.postId,
          });
        } catch (error) {
          throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post lookup failed.', error);
        }
        if (context === undefined) throw new CommentNotFoundError();
        if (
          request.shareId !== context.shareId ||
          context.post.visitorKey !== request.authority.visitorKey
        )
          throw new CommentNotFoundError();
        share = await ensureWriteShare(dependencies, context.shareId, clock());
        if (
          share.installationId !== request.installationId ||
          share.workspaceId !== request.workspaceId
        )
          throw new CommentNotFoundError();
        if (request.authority.displayName !== undefined) {
          await prepareVisitor(request.authority, request.installationId, clock().toISOString());
        }
      } else {
        try {
          context = await dependencies.comments.findPostContext({
            installationId: request.installationId,
            workspaceId: request.workspaceId,
            postId: request.postId,
          });
        } catch (error) {
          throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post lookup failed.', error);
        }
      }
      if (context === undefined) throw new CommentNotFoundError();
      if (
        request.authority.kind === 'moderator' &&
        context.post.actorId !== request.authority.actorId
      ) {
        throw new CommentNotFoundError();
      }
      let deleted: StoredCommentPost | undefined;
      try {
        deleted = await dependencies.comments.deletePost({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          postId: request.postId,
          deletedAt: clock().toISOString(),
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post deletion failed.', error);
      }
      if (deleted === undefined) throw new CommentNotFoundError();
      return outputPost(deleted, request.authority, share?.commentPolicy ?? 'off');
    },

    async moderatePost(request: {
      installationId: string;
      workspaceId: string;
      postId: string;
      actorId: string;
      hidden: boolean;
    }): Promise<CommentPost> {
      let updated: StoredCommentPost | undefined;
      try {
        updated = await dependencies.comments.setPostHidden({
          installationId: request.installationId,
          workspaceId: request.workspaceId,
          postId: request.postId,
          hiddenAt: request.hidden ? clock().toISOString() : null,
        });
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment post moderation failed.', error);
      }
      if (updated === undefined) throw new CommentNotFoundError();
      return outputPost(updated, { kind: 'moderator', actorId: request.actorId });
    },

    async summarizeArtifacts(request: {
      installationId: string;
      workspaceId: string;
      artifactIds: string[];
    }): Promise<CommentSummary[]> {
      try {
        return await dependencies.comments.summarizeArtifacts(request);
      } catch (error) {
        throw boundaryFailure('SERVICE_UNAVAILABLE', 'Comment summary lookup failed.', error);
      }
    },
  };
}
