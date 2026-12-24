import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { DotsThreeIcon } from '@phosphor-icons/react/DotsThree';
import { EyeIcon } from '@phosphor-icons/react/Eye';
import { GitForkIcon } from '@phosphor-icons/react/GitFork';
import { PencilSimpleIcon } from '@phosphor-icons/react/PencilSimple';
import { ShareNetworkIcon } from '@phosphor-icons/react/ShareNetwork';
import { SidebarSimpleIcon } from '@phosphor-icons/react/SidebarSimple';
import { SortAscendingIcon } from '@phosphor-icons/react/SortAscending';
import { SortDescendingIcon } from '@phosphor-icons/react/SortDescending';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import {
  type ArtifactRevision,
  type CommentThread,
  PUBLISHER_METADATA_KEYS,
  type ShareManagementSummary,
} from '@shelf/contracts';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Link, useLoaderData, useNavigate, useRevalidator, useSearchParams } from 'react-router';

import { formatBytes } from '../components/format.js';
import { readModeratorDisplayName } from '../components/review/moderator-identity.js';
import { markReviewThreadRead } from '../components/review/persistence.js';
import { applyCommentPostTransition } from '../components/review/thread-state.js';
import { ordinal, revisionSourceName } from '../components/revision-label.js';
import { isPhone, usePhone } from '../components/sheet/phone.js';
import {
  type ArtifactCommentPostMutation,
  createArtifactCommentReply,
  DashboardApiError,
  loadArtifactComments,
  renameArtifact,
  restoreArtifact,
  restoreLiveArtifact,
  revokeShare,
  updateArtifactCommentPost,
  updateArtifactCommentThread,
} from './api.js';
import { liveArtifactPath, liveArtifactTypes } from './live-artifact-types.js';
import { LiveArtifactPreview } from './live-artifact-preview.js';
import { LiveRevisionGroup } from './live-revision-group.js';
import { LiveEditModeControl } from './live-edit-mode.js';
import { ArtifactShareDialog } from './artifact-share-dialog.js';
import { DeleteArtifactDialog } from './delete-artifact-dialog.js';
import { Modal } from './dialogs.js';
import { ManagedArtifactContent } from './managed-artifact-content.js';
import type { ArtifactDetailPayload } from './routes.js';
import { shareSessionUsage, useShareManagedStatus } from './status.js';
import './artifact.css';

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function dateTime(value: string): string {
  return dateTimeFormatter.format(new Date(value));
}

const inspectorPanels = ['details', 'metadata', 'history', 'links'] as const;
type InspectorPanel = (typeof inspectorPanels)[number];

function inspectorPanel(value: string | null): InspectorPanel {
  return inspectorPanels.includes(value as InspectorPanel) ? (value as InspectorPanel) : 'details';
}

function RenameDialog({
  artifactId,
  currentName,
  open,
  onOpenChange,
}: {
  readonly artifactId: string;
  readonly currentName: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const revalidator = useRevalidator();
  const [name, setName] = useState(currentName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const nameRef = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await renameArtifact(artifactId, name);
      onOpenChange(false);
      void revalidator.revalidate();
    } catch (caught) {
      setError(caught instanceof DashboardApiError ? caught.message : 'Rename failed.');
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      canClose={!busy}
      description="Changes the display name only. Immutable revisions stay untouched."
      initialFocus={nameRef}
      onOpenChange={onOpenChange}
      open={open}
      title="Rename artifact"
    >
      <form className="dialog-form" onSubmit={submit}>
        <Input
          label="Display name"
          maxLength={255}
          onChange={(event) => setName(event.currentTarget.value)}
          ref={nameRef}
          required
          value={name}
        />
        {error === undefined ? null : <p className="form-error">{error}</p>}
        <div className="dialog-actions">
          <Button disabled={busy} onClick={() => onOpenChange(false)} type="button">
            Cancel
          </Button>
          <Button disabled={busy} loading={busy} type="submit" variant="primary">
            {busy ? 'Saving…' : 'Save name'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function RestoreDialog({
  workspaceId,
  artifactId,
  revision,
  onClose,
  onRestored,
}: {
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly revision: ArtifactRevision | null;
  readonly onClose: () => void;
  readonly onRestored: () => void;
}) {
  const revalidator = useRevalidator();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const idempotencyRef = useRef<{ revisionId: string; key: string } | undefined>(undefined);
  const close = () => {
    if (busy) return;
    idempotencyRef.current = undefined;
    onClose();
  };
  const restore = async () => {
    if (revision === null) return;
    setBusy(true);
    setError(undefined);
    try {
      if (idempotencyRef.current?.revisionId !== revision.revisionId) {
        idempotencyRef.current = { revisionId: revision.revisionId, key: crypto.randomUUID() };
      }
      const { key } = idempotencyRef.current;
      await (revision.kind === 'live'
        ? restoreLiveArtifact(artifactId, revision.revisionId, key)
        : restoreArtifact(workspaceId, artifactId, revision.revisionId, key));
      idempotencyRef.current = undefined;
      onClose();
      onRestored();
      void revalidator.revalidate();
    } catch (caught) {
      setError(caught instanceof DashboardApiError ? caught.message : 'Restore failed.');
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      canClose={!busy}
      description="Shelf creates a new latest revision. Existing history remains immutable."
      onOpenChange={(open) => {
        if (!open) close();
      }}
      open={revision !== null}
      title={
        revision === null
          ? 'Restore revision'
          : `Restore ${ordinal(revision.revisionNumber)} revision`
      }
    >
      <div className="dialog-form">
        <div className="confirmation-block">
          <span>Source</span>
          <strong>
            {revision === null
              ? ''
              : revision.kind === 'live'
                ? revision.publisherMetadata.title
                : revisionSourceName(revision)}
          </strong>
          <code>{revision?.revisionId}</code>
        </div>
        {error === undefined ? null : <p className="form-error">{error}</p>}
        <div className="dialog-actions">
          <Button disabled={busy} onClick={close} type="button">
            Cancel
          </Button>
          <Button disabled={busy} loading={busy} onClick={restore} type="button" variant="primary">
            {busy ? 'Restoring…' : 'Restore as latest'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function ShareRow({ share }: { readonly share: ShareManagementSummary }) {
  const revalidator = useRevalidator();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const status = useShareManagedStatus(share.status, share.expiresAt);
  const active = status === 'Active';
  const revocable = status !== 'Revoked';
  const shareUrl = new URL(share.url, window.location.origin).href;
  const revoke = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await revokeShare(share.workspaceId, share.shareId);
      setConfirming(false);
      void revalidator.revalidate();
    } catch (caught) {
      setError(caught instanceof DashboardApiError ? caught.message : 'Share revocation failed.');
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="share-row">
      <header className="share-row-heading">
        <div>
          <strong>{share.accessType === 'protected' ? 'Protected link' : 'Public link'}</strong>
          <span className="share-row-state" data-status={status}>
            <span aria-hidden="true" className="status-dot" />
            {status}
          </span>
        </div>
        <code title={share.shareId}>{share.shareId}</code>
      </header>
      <dl className="share-metadata">
        <div>
          <dt>Target</dt>
          <dd>
            {share.target.mode === 'latest' ? (
              'Latest revision'
            ) : (
              <span className="pinned-share-target">
                <strong>{ordinal(share.target.revisionNumber)} Revision</strong>
                <code title={share.target.revisionId}>{share.target.revisionId}</code>
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Link</dt>
          <dd>
            {active ? (
              <ClipboardText
                className="share-url-copy"
                labels={{ copyAction: 'Copy share URL' }}
                size="sm"
                text={shareUrl}
                tooltip={{ copiedText: 'Link copied', text: 'Copy link' }}
              />
            ) : (
              'Unavailable'
            )}
          </dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>
            <time dateTime={share.createdAt}>{dateTime(share.createdAt)}</time>
          </dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>
            {share.expiresAt === null ? (
              'Never'
            ) : (
              <time dateTime={share.expiresAt}>{dateTime(share.expiresAt)}</time>
            )}
          </dd>
        </div>
        {share.accessType === 'protected' ? (
          <div>
            <dt>Sessions</dt>
            <dd>{shareSessionUsage(share)}</dd>
          </div>
        ) : null}
        <div>
          <dt>Comments</dt>
          <dd>
            <span className="share-policy-badge">{share.commentPolicy ?? 'off'}</span>
          </dd>
        </div>
        <div>
          <dt>Revisions</dt>
          <dd>{share.revisionAccess === 'shared-history' ? 'Shared history' : 'Target only'}</dd>
        </div>
      </dl>
      {revocable ? (
        <footer className="share-row-actions">
          <Button
            className="danger-text"
            onClick={() => setConfirming(true)}
            size="sm"
            type="button"
            variant="ghost"
          >
            Revoke link
          </Button>
        </footer>
      ) : null}
      <Modal
        canClose={!busy}
        description={`${share.accessType === 'protected' ? 'The Protected link' : 'The Public link'} will stop resolving immediately. The artifact and revisions remain.`}
        onOpenChange={setConfirming}
        open={confirming}
        title="Revoke share link?"
      >
        <div className="dialog-form">
          {error === undefined ? null : <p className="form-error">{error}</p>}
          <div className="dialog-actions">
            <Button disabled={busy} onClick={() => setConfirming(false)} type="button">
              Cancel
            </Button>
            <Button
              disabled={busy}
              loading={busy}
              onClick={revoke}
              type="button"
              variant="destructive"
            >
              {busy ? 'Revoking…' : 'Revoke link'}
            </Button>
          </div>
        </div>
      </Modal>
    </li>
  );
}

export function ArtifactPage() {
  const payload = useLoaderData() as ArtifactDetailPayload;
  const { artifact, history } = payload;
  const viewedRevision = payload.revision;
  const navigate = useNavigate();
  const phone = usePhone();
  const [searchParams, setSearchParams] = useSearchParams();
  const [renameOpen, setRenameOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [restoreRevision, setRestoreRevision] = useState<ArtifactRevision | null>(null);
  const [commentThreads, setCommentThreads] = useState<readonly CommentThread[]>(payload.comments);
  const [commentNextCursor, setCommentNextCursor] = useState<string | null>(
    payload.commentsNextCursor,
  );
  const [loadingOlderComments, setLoadingOlderComments] = useState(false);
  const [commentSaving, setCommentSaving] = useState(false);
  const [commentError, setCommentError] = useState<string>();
  const pendingRootDeletionRef = useRef<Set<string>>(new Set());
  // oxlint-disable-next-line react/set-state-in-effect -- Revalidated loader data replaces the local thread list.
  useEffect(() => setCommentThreads(payload.comments), [payload.comments]);
  // oxlint-disable-next-line react/set-state-in-effect -- Revalidated loader data resets the pagination cursor.
  useEffect(() => setCommentNextCursor(payload.commentsNextCursor), [payload.commentsNextCursor]);
  const activePanel = inspectorPanel(searchParams.get('panel'));
  const historyOrder = searchParams.get('historyOrder') === 'oldest' ? 'oldest' : 'newest';
  const discussionOpen = searchParams.get('discussion') === '1';
  // A discussion link opens its sheet on a phone. Wider windows start with the sidebar closed.
  const [folderSidebarOpen, setFolderSidebarOpen] = useState(() => discussionOpen && isPhone());
  const activeThreadId = searchParams.get('thread') ?? undefined;
  useEffect(() => {
    if (!discussionOpen || activeThreadId === undefined) return;
    const activeThread = commentThreads.find((thread) => thread.threadId === activeThreadId);
    if (activeThread !== undefined) {
      markReviewThreadRead(artifact.artifactId, activeThread.threadId, activeThread.updatedAt);
    }
  }, [activeThreadId, artifact.artifactId, commentThreads, discussionOpen]);
  const artifactShares = useMemo(
    () => payload.shares.items.filter((share) => share.artifactId === artifact.artifactId),
    [artifact.artifactId, payload.shares.items],
  );
  const metadataEntries = useMemo(() => {
    const priority: readonly string[] = Object.values(PUBLISHER_METADATA_KEYS);
    return Object.entries(viewedRevision.publisherMetadata).sort(([left], [right]) => {
      const leftPriority = priority.indexOf(left);
      const rightPriority = priority.indexOf(right);
      if (leftPriority !== -1 || rightPriority !== -1) {
        if (leftPriority === -1) return 1;
        if (rightPriority === -1) return -1;
        return leftPriority - rightPriority;
      }
      return left.localeCompare(right);
    });
  }, [viewedRevision.publisherMetadata]);
  const selectPanel = (panel: InspectorPanel) => {
    const next = new URLSearchParams(searchParams);
    if (panel === 'details') next.delete('panel');
    else next.set('panel', panel);
    setInspectorOpen(true);
    setSearchParams(next, { defaultShouldRevalidate: false, replace: true });
  };
  const pageLink = (name: 'historyCursor' | 'shareCursor', cursor: string): string => {
    const next = new URLSearchParams(searchParams);
    next.set(name, cursor);
    if (name === 'historyCursor') next.delete('revision');
    return `?${next}`;
  };
  const toggleHistoryOrder = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('historyCursor');
    next.delete('revision');
    if (historyOrder === 'newest') next.set('historyOrder', 'oldest');
    else next.delete('historyOrder');
    setSearchParams(next, { replace: true });
  };
  const viewRevision = (revision: ArtifactRevision) => {
    const next = new URLSearchParams(searchParams);
    if (revision.revisionId === artifact.latestRevision.revisionId) next.delete('revision');
    else next.set('revision', revision.revisionId);
    setSearchParams(next, { replace: true });
  };
  const [focusedLine, setFocusedLine] = useState<number>();
  const [focusRequestId, setFocusRequestId] = useState(0);
  const selectThread = useCallback(
    (threadId: string) => {
      setFocusedLine(undefined);
      const next = new URLSearchParams(searchParams);
      if (threadId === '') next.delete('thread');
      else next.set('thread', threadId);
      next.set('discussion', '1');
      setSearchParams(next, { defaultShouldRevalidate: false, replace: true });
    },
    [searchParams, setSearchParams],
  );
  const navigateToThread = useCallback(
    (threadId: string) => {
      const thread = commentThreads.find((candidate) => candidate.threadId === threadId);
      const line = thread?.anchor.startLine;
      if (line === undefined) return;
      const next = new URLSearchParams(searchParams);
      next.set('thread', threadId);
      // Folder discussions live in the sidebar's discussion mode; drop back to
      // the tree so the anchored file and its source are visible.
      if (viewedRevision.kind === 'folder' || isPhone()) next.delete('discussion');
      else next.set('discussion', '1');
      setSearchParams(next, { defaultShouldRevalidate: false, replace: true });
      if (isPhone()) setFolderSidebarOpen(false);
      setFocusedLine(line);
      setFocusRequestId((current) => current + 1);
    },
    [commentThreads, searchParams, setSearchParams, viewedRevision.kind],
  );
  useEffect(() => {
    const pendingThreadIds = pendingRootDeletionRef.current;
    if (pendingThreadIds.size === 0) return;
    pendingRootDeletionRef.current = new Set();
    if (
      activeThreadId !== undefined &&
      pendingThreadIds.has(activeThreadId) &&
      !commentThreads.some((thread) => thread.threadId === activeThreadId)
    ) {
      selectThread('');
    }
  }, [activeThreadId, commentThreads, selectThread]);
  const toggleDiscussion = () => {
    const next = new URLSearchParams(searchParams);
    if (discussionOpen) {
      next.delete('discussion');
      next.delete('thread');
    } else {
      next.set('discussion', '1');
    }
    setSearchParams(next, { defaultShouldRevalidate: false, replace: true });
  };
  const setDiscussionMode = (mode: 'tree' | 'discussion') => {
    const next = new URLSearchParams(searchParams);
    if (mode === 'discussion') next.set('discussion', '1');
    else {
      next.delete('discussion');
      next.delete('thread');
    }
    setSearchParams(next, { defaultShouldRevalidate: false, replace: true });
  };
  const replyToThread = async (threadId: string, body: string) => {
    setCommentSaving(true);
    setCommentError(undefined);
    try {
      const moderatorName = readModeratorDisplayName();
      const post = await createArtifactCommentReply(
        artifact.workspaceId,
        artifact.artifactId,
        threadId,
        body,
        moderatorName === '' ? undefined : moderatorName,
      );
      setCommentThreads((current) =>
        current.map((thread) =>
          thread.threadId === threadId ? { ...thread, posts: [...thread.posts, post] } : thread,
        ),
      );
    } catch (cause) {
      setCommentError(cause instanceof Error ? cause.message : 'Could not reply to this thread.');
      throw cause;
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setCommentSaving(false);
    }
  };
  const setThreadStatus = async (threadId: string, status: 'resolve' | 'reopen') => {
    setCommentSaving(true);
    setCommentError(undefined);
    try {
      const updated = await updateArtifactCommentThread(
        artifact.workspaceId,
        artifact.artifactId,
        threadId,
        status,
      );
      setCommentThreads((current) =>
        current.map((thread) => (thread.threadId === updated.threadId ? updated : thread)),
      );
    } catch (cause) {
      setCommentError(cause instanceof Error ? cause.message : 'Could not update this thread.');
      throw cause;
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setCommentSaving(false);
    }
  };
  const mutatePost = async (
    postId: string,
    mutation: ArtifactCommentPostMutation,
    fallbackMessage: string,
  ) => {
    setCommentSaving(true);
    setCommentError(undefined);
    try {
      const updated = await updateArtifactCommentPost(
        artifact.workspaceId,
        artifact.artifactId,
        postId,
        mutation,
      );
      if (updated.deletedAt !== null) pendingRootDeletionRef.current.add(updated.threadId);
      setCommentThreads((current) => applyCommentPostTransition(current, updated).threads);
    } catch (cause) {
      setCommentError(cause instanceof Error ? cause.message : fallbackMessage);
      throw cause;
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setCommentSaving(false);
    }
  };
  const moderatePost = (postId: string, moderation: 'hide' | 'unhide') =>
    mutatePost(postId, { moderation }, 'Could not update this comment.');
  const editPost = (postId: string, body: string) =>
    mutatePost(postId, { action: 'edit', body }, 'Could not edit this comment.');
  const deletePost = (postId: string) =>
    mutatePost(postId, { action: 'delete' }, 'Could not delete this comment.');
  const loadOlderComments = async () => {
    if (commentNextCursor === null || loadingOlderComments) return;
    setLoadingOlderComments(true);
    // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    try {
      const page = await loadArtifactComments(
        artifact.workspaceId,
        artifact.artifactId,
        viewedRevision.revisionId,
        undefined,
        commentNextCursor,
      );
      setCommentThreads((current) => {
        const byId = new Map(current.map((thread) => [thread.threadId, thread]));
        for (const thread of page.items) byId.set(thread.threadId, thread);
        return [...byId.values()];
      });
      setCommentNextCursor(page.nextCursor);
    } finally {
      setLoadingOlderComments(false);
    }
  };
  const latest = artifact.latestRevision;
  const live = artifact.kind === 'live';
  const liveTypeLabel = liveArtifactTypes.find(({ value }) => value === artifact.liveType)?.label;
  const viewingLatest = viewedRevision.revisionId === latest.revisionId;
  const canViewHistory = !live || artifact.liveType === 'sheet' || artifact.liveType === 'slides';
  const previewRevision = canViewHistory ? viewedRevision : latest;
  const artifactTitle = viewedRevision.publisherMetadata.title?.trim() || artifact.name;
  const artifactDescription = viewedRevision.publisherMetadata.description?.trim();
  return (
    <div className="dashboard-page artifact-detail">
      <header className="page-heading artifact-heading">
        <div className="artifact-heading-copy">
          <div className="artifact-title-row">
            <h1 title={artifactTitle}>{artifactTitle}</h1>
            {phone ? null : (
              <Button
                aria-label="Rename artifact"
                className="artifact-rename-action"
                icon={PencilSimpleIcon}
                onClick={() => setRenameOpen(true)}
                shape="square"
                size="sm"
                title="Rename artifact"
                type="button"
                variant="ghost"
              />
            )}
          </div>
          {artifactDescription === undefined || artifactDescription.length === 0 ? null : (
            <p className="artifact-description" title={artifactDescription}>
              {artifactDescription}
            </p>
          )}
        </div>
        <div className="heading-actions">
          {live ? (
            <LinkButton
              href={liveArtifactPath(artifact.workspaceId, artifact.artifactId)}
              icon={PencilSimpleIcon}
              variant="secondary"
            >
              Open live editor
            </LinkButton>
          ) : (
            <LinkButton
              className="artifact-preview-action"
              href={`/preview/${encodeURIComponent(artifact.artifactId)}${viewingLatest ? '' : `?revision=${encodeURIComponent(viewedRevision.revisionId)}`}`}
              icon={EyeIcon}
              rel="noopener noreferrer"
              target="_blank"
              variant="secondary"
            >
              Preview
            </LinkButton>
          )}
          <Button
            className="artifact-share-action"
            icon={ShareNetworkIcon}
            onClick={() => setShareOpen(true)}
            size="sm"
            type="button"
            variant="primary"
          >
            Share
          </Button>
          {phone ? (
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={
                  <Button
                    aria-label={`More actions for ${artifactTitle}`}
                    className="artifact-more-action"
                    icon={DotsThreeIcon}
                    shape="square"
                    variant="secondary"
                  />
                }
              />
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item icon={PencilSimpleIcon} onClick={() => setRenameOpen(true)}>
                  Rename artifact
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  icon={TrashIcon}
                  onClick={() => setDeleteOpen(true)}
                  variant="danger"
                >
                  Delete artifact
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          ) : (
            <Button
              className="artifact-delete-action"
              icon={TrashIcon}
              onClick={() => setDeleteOpen(true)}
              size="sm"
              type="button"
              variant="secondary"
            >
              Delete
            </Button>
          )}
        </div>
      </header>

      <Group
        className="artifact-workbench"
        id="artifact-workbench"
        orientation="horizontal"
        style={{ height: 'min(760px, calc(100dvh - 196px))' }}
      >
        <Panel
          className="artifact-preview-panel"
          defaultSize="70%"
          id="artifact-preview"
          minSize={480}
        >
          <section className="managed-stage" aria-labelledby="preview-heading">
            <header className="managed-stage-bar">
              <span className="managed-stage-label" id="preview-heading">
                {live ? `Live ${liveTypeLabel?.toLowerCase() ?? 'artifact'}` : 'Artifact Preview'}
              </span>
              <div className="managed-stage-actions">
                <span>
                  {live
                    ? `${ordinal(previewRevision.revisionNumber)} Revision · Sealed`
                    : viewingLatest
                      ? `${ordinal(viewedRevision.revisionNumber)} Revision`
                      : `Viewing ${ordinal(viewedRevision.revisionNumber)} Revision`}
                </span>
                {!canViewHistory || viewingLatest ? null : (
                  <Button
                    onClick={() => viewRevision(latest)}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    View latest
                  </Button>
                )}
                <Button
                  aria-label={inspectorOpen ? 'Hide inspector' : 'Show inspector'}
                  className="inspector-toggle"
                  icon={SidebarSimpleIcon}
                  onClick={() => setInspectorOpen((open) => !open)}
                  shape="square"
                  size="sm"
                  title={inspectorOpen ? 'Hide inspector' : 'Show inspector'}
                  type="button"
                  variant="ghost"
                />
              </div>
            </header>
            {live && artifact.liveType !== undefined ? (
              <>
                <LiveArtifactPreview
                  artifactId={artifact.artifactId}
                  key={previewRevision.revisionId}
                  liveType={artifact.liveType}
                  revisionId={previewRevision.revisionId}
                />
                {payload.editMode !== undefined && (
                  <LiveEditModeControl
                    artifactId={artifact.artifactId}
                    initialMode={payload.editMode}
                    key={`${artifact.artifactId}:${payload.editMode}`}
                  />
                )}
              </>
            ) : (
              <ManagedArtifactContent
                bytes={payload.bytes}
                entries={payload.entries}
                discussionOpen={discussionOpen}
                revision={viewedRevision}
                review={{
                  activeThreadId,
                  canCreateThread: false,
                  error: commentError,
                  focusLine: focusedLine,
                  focusRequestId,
                  onNavigateToThread: navigateToThread,
                  loading: false,
                  loadingOlder: loadingOlderComments,
                  nextCursor: commentNextCursor,
                  moderator: true,
                  mode: discussionOpen ? 'discussion' : 'tree',
                  onCreateThread: async () => {
                    throw new Error('Moderators reply from an existing discussion.');
                  },
                  onDeletePost: deletePost,
                  onEditPost: editPost,
                  onModeratePost: moderatePost,
                  onModeChange: setDiscussionMode,
                  onLoadOlder: loadOlderComments,
                  onReply: replyToThread,
                  onSelectThread: selectThread,
                  onSetThreadStatus: setThreadStatus,
                  ...(viewedRevision.kind === 'folder'
                    ? {
                        onSidebarToggle: () => setFolderSidebarOpen((open) => !open),
                        sidebarControlsId: 'managed-folder-sidebar-content',
                        sidebarOpen: folderSidebarOpen,
                      }
                    : {}),
                  saving: commentSaving,
                  revisionId: viewedRevision.revisionId,
                  threads: commentThreads,
                }}
                onDiscussionToggle={toggleDiscussion}
              />
            )}
          </section>
        </Panel>

        {inspectorOpen ? (
          <>
            <Separator className="artifact-resize-handle" id="artifact-inspector-resize">
              <span aria-hidden="true" />
            </Separator>

            <Panel
              className="artifact-inspector-panel"
              defaultSize={400}
              groupResizeBehavior="preserve-pixel-size"
              id="artifact-inspector"
              maxSize={460}
              minSize={340}
            >
              <aside aria-label="Artifact inspector" className="artifact-inspector">
                <header className="artifact-inspector-nav">
                  <Tabs
                    activateOnFocus={false}
                    className="artifact-inspector-tabs"
                    onValueChange={(value) => selectPanel(inspectorPanel(value))}
                    size="sm"
                    tabs={[
                      { value: 'details', label: 'Details' },
                      { value: 'metadata', label: 'Metadata' },
                      { value: 'history', label: 'History' },
                      { value: 'links', label: 'Links' },
                    ]}
                    value={activePanel}
                    variant="underline"
                  />
                </header>

                <div className="artifact-inspector-content">
                  {activePanel === 'history' ? (
                    <section aria-labelledby="history-panel-heading" className="inspector-section">
                      <header className="inspector-section-heading">
                        <h2 id="history-panel-heading">Revision history</h2>
                        <Button
                          aria-label={
                            historyOrder === 'newest'
                              ? 'Revision order: newest first. Show oldest first'
                              : 'Revision order: oldest first. Show newest first'
                          }
                          className="history-sort-control"
                          icon={historyOrder === 'newest' ? SortDescendingIcon : SortAscendingIcon}
                          onClick={toggleHistoryOrder}
                          shape="square"
                          size="sm"
                          title={historyOrder === 'newest' ? 'Newest first' : 'Oldest first'}
                          type="button"
                          variant="ghost"
                        />
                      </header>
                      <ol className="revision-list">
                        {history.items.map((revision) => {
                          const liveGroup = history.liveGroups?.find(
                            (group) => group.revisionId === revision.revisionId,
                          );
                          const isLatest = revision.revisionId === latest.revisionId;
                          const isViewed = revision.revisionId === viewedRevision.revisionId;
                          const restoreSourceId =
                            revision.provenance.classification === 'restore'
                              ? revision.provenance.source.revisionId
                              : undefined;
                          const sourceRevision =
                            restoreSourceId === undefined
                              ? undefined
                              : history.items.find(
                                  (candidate) => candidate.revisionId === restoreSourceId,
                                );
                          return (
                            <li
                              className="revision-row"
                              data-current={isLatest}
                              data-viewed={isViewed}
                              key={revision.revisionId}
                            >
                              <header className="revision-row-heading">
                                <strong className="revision-index">
                                  {ordinal(revision.revisionNumber)}
                                </strong>
                                <div className="revision-row-actions">
                                  {isLatest ? (
                                    <span className="ledger-status" data-active="true">
                                      <span aria-hidden="true" className="status-dot" />
                                      Latest
                                    </span>
                                  ) : !canViewHistory ? null : isViewed ? (
                                    <span className="ledger-status" data-viewed="true">
                                      <span aria-hidden="true" className="status-dot" />
                                      Viewing
                                    </span>
                                  ) : (
                                    <Button
                                      onClick={() => viewRevision(revision)}
                                      size="sm"
                                      type="button"
                                      variant="ghost"
                                    >
                                      View
                                    </Button>
                                  )}
                                  {isLatest ? null : (
                                    <Button
                                      onClick={() => setRestoreRevision(revision)}
                                      size="sm"
                                      type="button"
                                      variant="ghost"
                                    >
                                      Restore
                                    </Button>
                                  )}
                                </div>
                              </header>
                              {liveGroup === undefined ? (
                                revision.kind === 'live' ? null : (
                                  <p className="revision-source">{revisionSourceName(revision)}</p>
                                )
                              ) : (
                                <LiveRevisionGroup group={liveGroup} />
                              )}
                              {restoreSourceId === undefined ? null : (
                                <div className="revision-lineage">
                                  <GitForkIcon aria-hidden="true" size={15} />
                                  <div>
                                    <strong>
                                      Restored from{' '}
                                      {sourceRevision === undefined
                                        ? 'an earlier revision'
                                        : ordinal(sourceRevision.revisionNumber)}
                                    </strong>
                                    <code>{restoreSourceId}</code>
                                  </div>
                                </div>
                              )}
                              <dl className="revision-metadata">
                                <div>
                                  <dt>{revision.kind === 'live' ? 'Saved' : 'Published'}</dt>
                                  <dd>
                                    <time dateTime={revision.createdAt}>
                                      {dateTime(revision.createdAt)}
                                    </time>
                                  </dd>
                                </div>
                                <div>
                                  <dt>Revision ID</dt>
                                  <dd>
                                    <code title={revision.revisionId}>{revision.revisionId}</code>
                                  </dd>
                                </div>
                              </dl>
                            </li>
                          );
                        })}
                      </ol>
                      {history.nextCursor === null ? null : (
                        <Link
                          className="control section-page-control"
                          to={pageLink('historyCursor', history.nextCursor)}
                        >
                          Next history page
                        </Link>
                      )}
                    </section>
                  ) : null}

                  {activePanel === 'details' ? (
                    <section aria-labelledby="details-panel-heading" className="inspector-section">
                      <header className="inspector-section-heading">
                        <h2 id="details-panel-heading">Details</h2>
                        {viewingLatest ? null : (
                          <span>Viewing {ordinal(viewedRevision.revisionNumber)}</span>
                        )}
                      </header>
                      <dl className="artifact-detail-ledger">
                        <div>
                          <dt>Artifact ID</dt>
                          <dd>
                            <ClipboardText
                              labels={{ copyAction: 'Copy artifact ID' }}
                              size="sm"
                              text={artifact.artifactId}
                            />
                          </dd>
                        </div>
                        <div>
                          <dt>Revision ID</dt>
                          <dd>
                            <ClipboardText
                              labels={{ copyAction: 'Copy revision ID' }}
                              size="sm"
                              text={viewedRevision.revisionId}
                            />
                          </dd>
                        </div>
                        <div>
                          <dt>Content hash</dt>
                          <dd>
                            <ClipboardText
                              labels={{ copyAction: 'Copy content hash' }}
                              size="sm"
                              text={viewedRevision.contentHash}
                            />
                          </dd>
                        </div>
                        <div>
                          <dt>Source</dt>
                          <dd>{revisionSourceName(viewedRevision)}</dd>
                        </div>
                        <div>
                          <dt>Kind</dt>
                          <dd>{viewedRevision.kind}</dd>
                        </div>
                        {viewedRevision.kind === 'file' ? (
                          <div>
                            <dt>Media type</dt>
                            <dd>{viewedRevision.mediaType}</dd>
                          </div>
                        ) : null}
                        <div>
                          <dt>Size</dt>
                          <dd>{formatBytes(viewedRevision.byteCount)}</dd>
                        </div>
                        <div>
                          <dt>Files</dt>
                          <dd>{viewedRevision.fileCount}</dd>
                        </div>
                        <div>
                          <dt>Published</dt>
                          <dd>{dateTime(viewedRevision.createdAt)}</dd>
                        </div>
                        <div>
                          <dt>Provenance</dt>
                          <dd>{viewedRevision.provenance.classification}</dd>
                        </div>
                      </dl>
                    </section>
                  ) : null}

                  {activePanel === 'metadata' ? (
                    <section aria-labelledby="metadata-panel-heading" className="inspector-section">
                      <header className="inspector-section-heading">
                        <h2 id="metadata-panel-heading">Metadata</h2>
                        {viewingLatest ? null : (
                          <span>Viewing {ordinal(viewedRevision.revisionNumber)}</span>
                        )}
                      </header>
                      {metadataEntries.length === 0 ? (
                        <p className="section-empty">No publisher metadata for this revision.</p>
                      ) : (
                        <dl className="artifact-metadata-list">
                          {metadataEntries.map(([key, value]) => (
                            <div key={key}>
                              <dt>
                                {key === PUBLISHER_METADATA_KEYS.title
                                  ? 'Title'
                                  : key === PUBLISHER_METADATA_KEYS.description
                                    ? 'Description'
                                    : key}
                              </dt>
                              <dd>
                                {value.length === 0 ? (
                                  <span className="empty-value">Empty</span>
                                ) : (
                                  value
                                )}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                    </section>
                  ) : null}

                  {activePanel === 'links' ? (
                    <section aria-labelledby="links-panel-heading" className="inspector-section">
                      <header className="inspector-section-heading">
                        <h2 id="links-panel-heading">Share links</h2>
                        <Button onClick={() => setShareOpen(true)} size="sm" variant="secondary">
                          New link
                        </Button>
                      </header>
                      {artifactShares.length === 0 ? (
                        <p className="section-empty">
                          {payload.shares.nextCursor === null
                            ? 'No share links for this artifact.'
                            : 'No links for this artifact on this loaded page.'}
                        </p>
                      ) : (
                        <ul className="share-list">
                          {artifactShares.map((share) => (
                            <ShareRow key={share.shareId} share={share} />
                          ))}
                        </ul>
                      )}
                      {payload.shares.nextCursor === null ? null : (
                        <Link
                          className="control section-page-control"
                          to={pageLink('shareCursor', payload.shares.nextCursor)}
                        >
                          Next share page
                        </Link>
                      )}
                    </section>
                  ) : null}
                </div>
              </aside>
            </Panel>
          </>
        ) : null}
      </Group>

      <RenameDialog
        artifactId={artifact.artifactId}
        currentName={artifact.name}
        onOpenChange={setRenameOpen}
        open={renameOpen}
      />
      <RestoreDialog
        artifactId={artifact.artifactId}
        onClose={() => setRestoreRevision(null)}
        onRestored={() => viewRevision(latest)}
        revision={restoreRevision}
        workspaceId={artifact.workspaceId}
      />
      <ArtifactShareDialog
        artifact={artifact}
        onOpenChange={setShareOpen}
        open={shareOpen}
        revisions={history.items}
      />
      <DeleteArtifactDialog
        artifact={deleteOpen ? artifact : undefined}
        onDeleted={() => {
          setDeleteOpen(false);
          void navigate(`/app/w/${encodeURIComponent(artifact.workspaceId)}/artifacts`, {
            replace: true,
          });
        }}
        onOpenChange={setDeleteOpen}
      />
    </div>
  );
}
