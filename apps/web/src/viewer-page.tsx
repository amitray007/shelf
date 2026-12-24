import type { CommentAnchor, FolderEntry } from '@shelf/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useLoaderData,
  useLocation,
  useNavigate,
  useNavigation,
  useRevalidator,
} from 'react-router';
import {
  loadViewerFileBytes,
  loadViewerFolderEntries,
  loadViewerFolderEntryBytes,
  loadViewerFolderPage,
  type PublicSharePayload,
  checkViewerShare,
  type ViewerAuthority,
  viewerShareActionUrl,
  viewerShareDownloadUrl,
  viewerSharePreviewUrl,
} from './api.js';
import type { ViewerShareReference } from './capability.js';
import { type ArtifactFileContent, ArtifactFileView } from './components/artifact-file-view.js';
import type { FolderBrowserReview } from './components/folder-browser.js';
import { LazyFolderBrowser as FolderBrowser, LazyLiveShareView } from './components/lazy-views.js';
import { RendererFrame } from './components/renderer-frame.js';
import { DiscussionPanel } from './components/review/discussion-panel.js';
import { readReviewValue, writeReviewValue } from './components/review/persistence.js';
import type { ReviewSidebarMode } from './components/review/types.js';
import { reviewPanelStorageKey, useViewerReview } from './components/review/use-review.js';
import { ViewerControls, ViewerSidebarLauncher } from './components/viewer-controls.js';
import {
  ViewerRail,
  ViewerRevisionLoadingState,
  ViewerUpdateNotification,
} from './components/viewer-shell.js';
import { isPhone } from './components/sheet/phone.js';
import { replaceAddress } from './components/sheet/sheet-history.js';
import { ViewerSidebarSplit } from './components/viewer-sidebar-split.js';
import {
  type FileShareResolution,
  type FolderShareResolution,
  type ShareRevisionPointer,
  shareLatestRevision,
  shareRevisionAccess,
} from './share-types.js';
import { recoverViewerOperation } from './viewer-recovery.js';
import { isTransientViewerFailure } from './viewer-retry.js';
import { viewerSessionToken } from './viewer-session.js';

export function updateViewerThreadUrl(currentUrl: string, threadId: string): string {
  const url = new URL(currentUrl, 'https://shelf.invalid');
  if (threadId === '') url.searchParams.delete('thread');
  else url.searchParams.set('thread', threadId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function readViewerSidebarOpen(
  resolution: FileShareResolution | FolderShareResolution,
): boolean {
  // A phone opens on the artifact; the panel would cover it.
  if (isPhone()) return false;
  const persisted = readReviewValue(reviewPanelStorageKey(resolution));
  if (persisted === 'open') return true;
  if (persisted === 'closed') return false;
  return resolution.artifact.kind === 'folder' && typeof window !== 'undefined';
}

type ViewerDownload = (action: () => string) => Promise<void>;

function FileArtifact({
  payload,
  review,
  sidebarOpen,
  onOpenSidebar,
  onDownload,
  onLoadFailed,
}: {
  readonly payload: Extract<PublicSharePayload, { kind: 'file' }>;
  readonly onDownload: ViewerDownload;
  readonly onLoadFailed: () => void;
  readonly review?: React.ComponentProps<typeof ArtifactFileView>['review'];
  readonly sidebarOpen?: boolean | undefined;
  readonly onOpenSidebar?: (() => void) | undefined;
}) {
  const [content, setContent] = useState<ArtifactFileContent>(() =>
    payload.needsBytes
      ? { status: 'loading' }
      : {
          status: 'ready',
          ...(payload.previewUrl === undefined ? {} : { previewUrl: payload.previewUrl }),
        },
  );
  useEffect(() => {
    if (!payload.needsBytes) {
      // oxlint-disable-next-line react/set-state-in-effect -- Reset content for the current payload before starting its request.
      setContent({
        status: 'ready',
        ...(payload.previewUrl === undefined ? {} : { previewUrl: payload.previewUrl }),
      });
      return;
    }
    const controller = new AbortController();
    setContent({ status: 'loading' });
    void recoverViewerOperation(
      () => loadViewerFileBytes(payload.resolution, payload.authority, controller.signal),
      controller.signal,
      // oxlint-disable-next-line promise/prefer-catch -- The rejection handler must run only when the original promise rejects.
    ).then(
      (bytes) => {
        if (!controller.signal.aborted) setContent({ status: 'ready', bytes });

        return undefined;
      },
      () => {
        if (controller.signal.aborted) return;
        setContent({ status: 'failed' });
        onLoadFailed();
      },
    );
    return () => controller.abort();
  }, [payload, onLoadFailed]);
  const download = useCallback(
    () => onDownload(() => viewerShareActionUrl(payload.resolution, payload.authority)),
    [onDownload, payload.authority, payload.resolution],
  );
  return (
    <ArtifactFileView
      capabilities={{
        download,
        ...(payload.rendererOrigin === undefined
          ? {}
          : {
              isolatedHtml: {
                origin: payload.rendererOrigin,
                render: (renderer, theme) => (
                  <div className="artifact-surface artifact-html">
                    <RendererFrame
                      authority={payload.authority}
                      onUnavailable={onLoadFailed}
                      renderer={renderer}
                      resolution={payload.resolution}
                      theme={theme}
                    />
                  </div>
                ),
              },
            }),
      }}
      content={content}
      file={{
        id: payload.resolution.revision.revisionId,
        mediaType: payload.resolution.revision.mediaType,
        name: payload.resolution.revision.originalFileName,
      }}
      review={review}
      {...(onOpenSidebar === undefined || sidebarOpen === undefined
        ? {}
        : {
            sidebar: {
              controlsId: 'viewer-discussion-sidebar',
              label: 'file discussions sidebar',
              onToggle: onOpenSidebar,
              open: sidebarOpen,
            },
          })}
    />
  );
}

function submitViewerDownload(
  action: string,
  authority: ViewerAuthority,
  resolution: FileShareResolution | FolderShareResolution,
) {
  const form = document.createElement('form');
  form.action = action;
  form.method = authority.accessType === 'protected' ? 'post' : 'get';
  form.hidden = true;
  const addField = (name: string, value: string) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  };
  if (authority.accessType === 'protected') {
    addField('token', viewerSessionToken(authority));
    addField('revisionId', resolution.revision.revisionId);
  } else {
    // A GET form replaces its action's query with its own fields.
    for (const [name, value] of new URL(action, window.location.href).searchParams)
      addField(name, value);
  }
  document.body.append(form);
  try {
    form.submit();
  } finally {
    form.remove();
  }
}

function FolderArtifact({
  payload,
  review,
  sidebarOpen,
  onSidebarToggle,
  onDownload,
  onLoadFailed,
}: {
  readonly payload: Extract<PublicSharePayload, { kind: 'folder' }>;
  readonly onDownload: ViewerDownload;
  readonly onLoadFailed: () => void;
  readonly review?: FolderBrowserReview | undefined;
  readonly sidebarOpen: boolean;
  readonly onSidebarToggle: () => void;
}) {
  const [tree, setTree] = useState({
    payload,
    entries: [] as readonly FolderEntry[],
    failed: false,
    loading: true,
  });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- Start a fresh tree for the current payload and pagination retry.
    setTree({
      payload,
      entries: [],
      failed: false,
      loading: true,
    });
    const loadTree = async () => {
      const first = await loadViewerFolderPage(
        payload.resolution,
        payload.authority,
        controller.signal,
      );
      let entries: readonly FolderEntry[] = first.items;
      const cursor = first.nextCursor;
      if (controller.signal.aborted) return;
      setTree({ payload, entries, failed: false, loading: Boolean(cursor) });
      if (!cursor) return;
      entries = await loadViewerFolderEntries(
        payload.resolution,
        payload.authority,
        controller.signal,
        {
          entries,
          cursor,
          onEntries: (nextEntries) => {
            if (!controller.signal.aborted)
              setTree({ payload, entries: nextEntries, failed: false, loading: true });
          },
        },
      );
      if (!controller.signal.aborted) setTree({ payload, entries, failed: false, loading: false });
    };
    void recoverViewerOperation(loadTree, controller.signal).catch(() => {
      if (controller.signal.aborted) return;
      setTree((current) => ({ ...current, failed: true, loading: false }));
      onLoadFailed();
    });
    return () => controller.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry explicitly restarts failed pagination.
  }, [payload, retry, onLoadFailed]);
  const currentTree =
    tree.payload === payload ? tree : { entries: [], failed: false, loading: true };
  const loadFile = useCallback(
    (path: string, signal: AbortSignal) =>
      recoverViewerOperation(
        () => loadViewerFolderEntryBytes(payload.resolution, payload.authority, path, signal),
        signal,
      ),
    [payload.authority, payload.resolution],
  );
  const loadPreviewUrl = useCallback(
    (path: string) => viewerSharePreviewUrl(payload.resolution, payload.authority, path),
    [payload.authority, payload.resolution],
  );
  const downloadFile = useCallback(
    (path: string) =>
      onDownload(() => viewerShareDownloadUrl(payload.resolution, payload.authority, path)),
    [onDownload, payload.authority, payload.resolution],
  );
  return (
    <FolderBrowser
      authority={payload.authority}
      entries={currentTree.entries}
      treeComplete={!currentTree.loading && !currentTree.failed}
      treeLoading={currentTree.loading}
      treeStatus={
        currentTree.failed ? (
          <span>
            Some files could not be loaded.{' '}
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              Retry
            </button>
          </span>
        ) : currentTree.loading ? (
          currentTree.entries.length === 0 ? (
            'Loading files…'
          ) : (
            'Loading more files…'
          )
        ) : undefined
      }
      key={payload.resolution.revision.revisionId}
      loadFile={loadFile}
      loadPreviewUrl={loadPreviewUrl}
      downloadFile={downloadFile}
      onLoadFailed={onLoadFailed}
      rendererOrigin={payload.rendererOrigin}
      resolution={payload.resolution}
      {...(review === undefined
        ? {
            navigation: {
              onSidebarToggle,
              sidebarControlsId: 'viewer-folder-sidebar',
              sidebarOpen,
            },
          }
        : { review })}
    />
  );
}

export function ViewerPage() {
  const payload = useLoaderData() as PublicSharePayload;
  return <RevisionViewerPage payload={payload} />;
}

function RevisionViewerPage({ payload }: { payload: PublicSharePayload }) {
  const artifactTitle =
    payload.resolution.revision.publisherMetadata?.title?.trim() ||
    payload.resolution.revision.title?.trim() ||
    payload.resolution.artifact.name;
  const location = useLocation();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const { revalidate } = useRevalidator();
  const revisionLoading = navigation.state === 'loading';
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const updateCheck = useRef<AbortController | null>(null);
  const [latestAvailable, setLatestAvailable] = useState<ShareRevisionPointer | undefined>(() => {
    const latestRevision = shareLatestRevision(payload.resolution);
    return payload.resolution.revision.revisionId === latestRevision.revisionId
      ? undefined
      : latestRevision;
  });
  useEffect(() => {
    const latestRevision = shareLatestRevision(payload.resolution);
    // oxlint-disable-next-line react/set-state-in-effect -- Clear or update the latest-revision notice when the payload changes.
    setLatestAvailable(
      payload.resolution.revision.revisionId === latestRevision.revisionId
        ? undefined
        : latestRevision,
    );
  }, [payload.resolution]);
  const readLatestRevision = useCallback(
    async (signal?: AbortSignal) => {
      const reference: ViewerShareReference =
        payload.authority.accessType === 'protected'
          ? { accessType: 'protected', shareId: payload.authority.shareId }
          : { accessType: 'public', publicCode: payload.authority.publicCode };
      const current = await checkViewerShare(reference, payload.authority, signal);
      const latestRevision = shareLatestRevision(current);
      if (!signal?.aborted)
        setLatestAvailable(
          latestRevision.revisionId === payload.resolution.revision.revisionId
            ? undefined
            : latestRevision,
        );
      return latestRevision;
    },
    [payload.authority, payload.resolution],
  );
  const checkForUpdates = useCallback(
    async (manual = false) => {
      if (payload.resolution.target.mode === 'pinned' && !manual) return;
      if (manual) setCheckingUpdates(true);
      if (updateCheck.current !== null) return;
      const controller = new AbortController();
      updateCheck.current = controller;
      try {
        await readLatestRevision(controller.signal);
      } catch {
        // A failed background check must not replace content that is already open.
        // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
      } finally {
        if (updateCheck.current === controller) {
          updateCheck.current = null;
          setCheckingUpdates(false);
        }
      }
    },
    [payload.resolution, readLatestRevision],
  );
  const checkAfterFailedLoad = useCallback(() => void checkForUpdates(), [checkForUpdates]);
  const downloadStarting = useRef(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const download = useCallback(
    async (action: () => string) => {
      if (downloadStarting.current) return;
      downloadStarting.current = true;
      setDownloadFailed(false);
      const { resolution } = payload;
      try {
        // A target-only Latest link refuses a replaced revision with a bare error page.
        const replaced =
          resolution.target.mode === 'latest' &&
          shareRevisionAccess(resolution) === 'target-only' &&
          (await readLatestRevision()).revisionId !== resolution.revision.revisionId;
        if (!replaced) submitViewerDownload(action(), payload.authority, resolution);
      } catch (error) {
        // The route loader meets the same refusal and shows that access ended.
        if (isTransientViewerFailure(error)) setDownloadFailed(true);
        else void revalidate();
      }
      downloadStarting.current = false;
    },
    [payload, readLatestRevision, revalidate],
  );
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Reset the update status before polling for the new payload.
    setCheckingUpdates(false);
    const checkWhenVisible = () => {
      if (document.visibilityState === 'visible') void checkForUpdates();
    };
    window.addEventListener('focus', checkWhenVisible);
    document.addEventListener('visibilitychange', checkWhenVisible);
    return () => {
      window.removeEventListener('focus', checkWhenVisible);
      document.removeEventListener('visibilitychange', checkWhenVisible);
      updateCheck.current?.abort();
      updateCheck.current = null;
    };
  }, [checkForUpdates]);
  // A live working view already shows every change as it syncs, so a newer sealed revision is not news.
  const liveWorking = payload.kind === 'live' && !payload.sealed;
  const hasNewUpdate =
    !liveWorking &&
    payload.resolution.target.mode === 'latest' &&
    latestAvailable !== undefined &&
    latestAvailable.revisionId !== shareLatestRevision(payload.resolution).revisionId;
  const selectRevision = useCallback(
    (revisionId: string | null) => {
      const next = new URLSearchParams(location.search);
      next.delete('sealed');
      next.delete('revision');
      if (revisionId !== null) {
        if (
          payload.kind === 'live' &&
          payload.resolution.target.mode === 'latest' &&
          shareRevisionAccess(payload.resolution) === 'target-only'
        ) {
          next.set('sealed', '1');
        } else {
          next.set('revision', revisionId);
        }
      }
      next.delete('thread');
      void navigate(
        { pathname: location.pathname, search: next.size === 0 ? '' : `?${next}` },
        { replace: false },
      );
    },
    [location.pathname, location.search, navigate, payload],
  );
  const handleRevisionMismatch = useCallback(
    (anchor: CommentAnchor) => {
      // A file anchor has no text/range to remap, so refreshing Latest is safe.
      // Keep line/range viewers on the rendered revision so their draft and
      // anchor cannot be silently attached to a different revision.
      if (anchor.kind === 'file') revalidate();
    },
    [revalidate],
  );
  const review = useViewerReview(
    payload.resolution,
    payload.authority,
    payload.resolution.commentPolicy,
    handleRevisionMismatch,
  );
  const discussionEnabled = review.enabled;
  const [discussionOpen, setDiscussionOpen] = useState(() =>
    discussionEnabled && new URLSearchParams(location.search).has('thread')
      ? true
      : readViewerSidebarOpen(payload.resolution),
  );
  const [folderMode, setFolderMode] = useState<ReviewSidebarMode>(() =>
    (review.enabled && new URLSearchParams(location.search).has('thread')) ||
    readReviewValue(`${reviewPanelStorageKey(payload.resolution)}:mode`) === 'discussion'
      ? 'discussion'
      : 'tree',
  );
  const [focusedLine, setFocusedLine] = useState<number>();
  const [focusRequestId, setFocusRequestId] = useState(0);

  useEffect(() => {
    const threadId = new URLSearchParams(window.location.search).get('thread');
    if (threadId !== null && discussionEnabled) {
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The effect tracks the thread route and review operations without depending on a fresh review object.
      review.selectThread(threadId);
      // oxlint-disable-next-line react/set-state-in-effect -- Open the discussion panel when navigation requests a thread.
      setDiscussionOpen(true);
      if (payload.kind === 'folder') setFolderMode('discussion');
    }
    // oxlint-disable-next-line react/exhaustive-deps -- Depend on stable review members so the effect does not rerun on every render.
  }, [payload.kind, discussionEnabled, review.selectThread]);

  const setDiscussionVisibility = (open: boolean) => {
    setDiscussionOpen(open);
    writeReviewValue(reviewPanelStorageKey(payload.resolution), open ? 'open' : 'closed');
  };
  const setMode = (mode: ReviewSidebarMode) => {
    setFolderMode(mode);
    writeReviewValue(`${reviewPanelStorageKey(payload.resolution)}:mode`, mode);
  };
  const selectReviewThread = (threadId: string) => {
    setFocusedLine(undefined);
    review.selectThread(threadId);
    if (typeof window !== 'undefined') {
      replaceAddress(
        updateViewerThreadUrl(
          `${window.location.pathname}${window.location.search}${window.location.hash}`,
          threadId,
        ),
      );
    }
    if (payload.kind !== 'folder') setDiscussionVisibility(true);
    else if (threadId !== '') setMode('discussion');
  };
  const clearReviewNavigation = () => selectReviewThread('');
  const navigateToReviewThread = (threadId: string) => {
    const thread = review.threads.find((candidate) => candidate.threadId === threadId);
    const line = thread?.anchor.startLine;
    if (line === undefined) return;
    selectReviewThread(threadId);
    setFocusedLine(line);
    setFocusRequestId((current) => current + 1);
    if (payload.kind === 'folder') setMode('tree');
    if (isPhone()) setDiscussionVisibility(false);
  };

  useEffect(() => {
    document.title = `${artifactTitle} · shelf`;
    return () => {
      document.title = 'shelf';
    };
  }, [artifactTitle]);

  return (
    <ViewerControls
      key={payload.resolution.shareId}
      board={payload.kind === 'live' && payload.liveType === 'board'}
      title={artifactTitle}
      metadata={payload.resolution.revision.publisherMetadata}
      revision={payload.resolution.revision}
      actions={
        <ViewerRail
          authority={payload.authority}
          checkingUpdates={checkingUpdates}
          onCheckUpdates={() => void checkForUpdates(true)}
          onRevisionSelect={selectRevision}
          {...(payload.kind === 'live' && payload.resolution.target.mode === 'latest'
            ? { liveWorking: !payload.sealed }
            : {})}
          resolution={payload.resolution}
          {...(latestAvailable === undefined || hasNewUpdate ? {} : { latestAvailable })}
        />
      }
    >
      {hasNewUpdate ? (
        <ViewerUpdateNotification
          refreshing={revisionLoading}
          onRefresh={() => selectRevision(null)}
        />
      ) : downloadFailed ? (
        <div className="viewer-update-notification">
          {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Matches the update notice. */}
          <p role="status">The download could not start. Check your connection and try again.</p>
          <button onClick={() => setDownloadFailed(false)} type="button">
            Dismiss
          </button>
        </div>
      ) : null}
      {payload.kind !== 'folder' && discussionEnabled ? (
        <ViewerSidebarLauncher
          controlsId="viewer-discussion-sidebar"
          discussion
          open={discussionOpen}
          onToggle={() => setDiscussionVisibility(!discussionOpen)}
        />
      ) : null}
      <main aria-busy={revisionLoading} className="viewer-main">
        {revisionLoading ? <ViewerRevisionLoadingState /> : null}
        {payload.kind !== 'folder' ? (
          discussionEnabled ? (
            <ViewerSidebarSplit
              content={
                payload.kind === 'live' ? (
                  <LazyLiveShareView payload={payload} />
                ) : (
                  <FileArtifact
                    key={payload.resolution.revision.revisionId}
                    payload={payload}
                    onDownload={download}
                    onLoadFailed={checkAfterFailedLoad}
                    onOpenSidebar={() => setDiscussionVisibility(!discussionOpen)}
                    review={{
                      canCreateThread: review.writable,
                      revisionId: payload.resolution.revision.revisionId,
                      threads: review.threads,
                      activeThreadId: review.activeThreadId,
                      onCreateThread: review.createThread,
                      onDeletePost: review.deletePost,
                      onEditPost: review.editPost,
                      focusLine: focusedLine,
                      focusRequestId,
                      onSelectThread: selectReviewThread,
                      saving: review.saving,
                    }}
                    sidebarOpen={discussionOpen}
                  />
                )
              }
              onClose={() => setDiscussionVisibility(false)}
              sidebarOpen={discussionOpen}
              sidebar={
                <DiscussionPanel
                  activeThreadId={review.activeThreadId}
                  collapsed={!discussionOpen}
                  collapsible
                  error={review.error}
                  loading={review.loading}
                  loadingOlder={review.loadingOlder}
                  nextCursor={review.nextCursor}
                  newAnchor={
                    review.writable
                      ? { revisionId: payload.resolution.revision.revisionId, kind: 'file' }
                      : undefined
                  }
                  onClose={() => setDiscussionVisibility(false)}
                  onLoadOlder={review.loadOlder}
                  onCreateThread={review.createThread}
                  onDeletePost={review.deletePost}
                  onEditPost={review.editPost}
                  onReply={review.reply}
                  onSelectThread={selectReviewThread}
                  onNavigateToThread={navigateToReviewThread}
                  onSetThreadStatus={review.setThreadStatus}
                  publicViewer
                  saving={review.saving}
                  sidebarControlsId="viewer-discussion-sidebar"
                  threads={review.threads}
                />
              }
            />
          ) : payload.kind === 'live' ? (
            <LazyLiveShareView payload={payload} />
          ) : (
            <FileArtifact
              key={payload.resolution.revision.revisionId}
              payload={payload}
              onDownload={download}
              onLoadFailed={checkAfterFailedLoad}
            />
          )
        ) : (
          <FolderArtifact
            payload={payload}
            onDownload={download}
            onLoadFailed={checkAfterFailedLoad}
            review={
              review.enabled
                ? {
                    canCreateThread: review.writable,
                    revisionId: payload.resolution.revision.revisionId,
                    threads: review.threads,
                    activeThreadId: review.activeThreadId,
                    focusLine: focusedLine,
                    focusRequestId,
                    loading: review.loading,
                    loadingOlder: review.loadingOlder,
                    nextCursor: review.nextCursor,
                    onLoadOlder: review.loadOlder,
                    saving: review.saving,
                    error: review.error,
                    mode: folderMode,
                    sidebarOpen: discussionOpen,
                    onSidebarToggle: () => setDiscussionVisibility(!discussionOpen),
                    sidebarControlsId: 'viewer-folder-sidebar',
                    onModeChange: setMode,
                    onSelectFile: clearReviewNavigation,
                    onSelectThread: selectReviewThread,
                    onNavigateToThread: navigateToReviewThread,
                    onCreateThread: review.createThread,
                    onReply: review.reply,
                    onSetThreadStatus: review.setThreadStatus,
                    onEditPost: review.editPost,
                    onDeletePost: review.deletePost,
                  }
                : undefined
            }
            onSidebarToggle={() => setDiscussionVisibility(!discussionOpen)}
            sidebarOpen={discussionOpen}
          />
        )}
      </main>
    </ViewerControls>
  );
}
