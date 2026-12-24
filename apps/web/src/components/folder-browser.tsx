import type { FileTreeDirectoryHandle } from '@pierre/trees';
import { FileTree, useFileTree } from '@pierre/trees/react';
import type { CommentAnchor, CommentThread, FolderEntry } from '@shelf/contracts';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ViewerAuthority } from '../api.js';
import { folderDefaultPath } from '../folder-landing.js';
import {
  MAX_IMAGE_PREVIEW_BYTES,
  requiresClientBytes,
  selectRenderer,
  supportsSourceView,
  usesPreviewUrl,
} from '../rendering.js';
import type { FolderShareResolution } from '../share-types.js';
import { type ArtifactFileContent, ArtifactFileView } from './artifact-file-view.js';
import { ArtifactLoadingState } from './boot-views.js';
import { FileView, viewerSessionStorageKey } from './file-view.js';
import { RendererFrame } from './renderer-frame.js';
import { DiscussionPanel } from './review/discussion-panel.js';
import { ReviewSidebarToolbar } from './review/sidebar-toolbar.js';
import type { ReviewSidebarMode, ReviewThreadFilter } from './review/types.js';
import { useViewerControls, ViewerSidebarLauncher } from './viewer-controls.js';
import { isPhone } from './sheet/phone.js';
import { ViewerSidebarSplit } from './viewer-sidebar-split.js';

export interface FolderBrowserReview {
  readonly moderator?: boolean | undefined;
  readonly canCreateThread: boolean;
  readonly revisionId: string;
  readonly threads: readonly CommentThread[];
  readonly activeThreadId?: string | undefined;
  readonly focusLine?: number | undefined;
  readonly focusRequestId?: number | undefined;
  readonly loading?: boolean | undefined;
  readonly loadingOlder?: boolean | undefined;
  readonly nextCursor?: string | null | undefined;
  readonly onLoadOlder?: (() => Promise<void>) | undefined;
  readonly saving?: boolean | undefined;
  readonly error?: string | undefined;
  readonly mode: ReviewSidebarMode;
  readonly sidebarOpen?: boolean | undefined;
  readonly onSidebarToggle?: (() => void) | undefined;
  readonly sidebarControlsId?: string | undefined;
  readonly onModeChange: (mode: ReviewSidebarMode) => void;
  readonly onSelectFile?: ((path: string) => void) | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onNavigateToThread?: ((threadId: string) => void) | undefined;
  readonly onCreateThread: (anchor: CommentAnchor, body: string) => Promise<void>;
  readonly onReply: (threadId: string, body: string) => Promise<void>;
  readonly onSetThreadStatus: (threadId: string, status: 'resolve' | 'reopen') => Promise<void>;
  readonly onModeratePost?:
    | ((postId: string, moderation: 'hide' | 'unhide') => Promise<void>)
    | undefined;
  readonly onEditPost?: ((postId: string, body: string) => Promise<void>) | undefined;
  readonly onDeletePost?: ((postId: string) => Promise<void>) | undefined;
}

interface FolderBrowserProps {
  readonly authority?: ViewerAuthority | undefined;
  readonly entries: readonly FolderEntry[];
  readonly treeStatus?: ReactNode;
  readonly treeLoading?: boolean | undefined;
  readonly treeComplete?: boolean;
  readonly loadFile: (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;
  readonly loadPreviewUrl?: ((path: string) => string) | undefined;
  readonly downloadFile?: ((path: string) => void) | undefined;
  /** Called when a file may not have loaded, including previews that fail without saying so. */
  readonly onLoadFailed?: (() => void) | undefined;
  readonly rendererOrigin?: string | undefined;
  readonly resolution?: FolderShareResolution | undefined;
  readonly review?: FolderBrowserReview | undefined;
  readonly navigation?: FolderBrowserNavigation | undefined;
}

export interface FolderBrowserNavigation {
  readonly sidebarOpen: boolean;
  readonly onSidebarToggle: () => void;
  readonly sidebarControlsId?: string | undefined;
}

function readExpandedTreePaths(paths: readonly string[]): readonly string[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed = JSON.parse(
      window.sessionStorage.getItem(viewerSessionStorageKey('folder-tree')) ?? 'null',
    );
    if (!Array.isArray(parsed)) return null;
    const available = new Set(paths.filter((path) => path.endsWith('/')));
    return parsed.filter((path): path is string => typeof path === 'string' && available.has(path));
  } catch {
    return null;
  }
}

function readSelectedFilePath(filePaths: ReadonlySet<string> | undefined): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const value = window.sessionStorage.getItem(viewerSessionStorageKey('folder-selected-file'));
    return value !== null && (filePaths === undefined || filePaths.has(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

function expandedTreePaths(
  paths: readonly string[],
  model: ReturnType<typeof useFileTree>['model'],
) {
  return paths.filter((path) => {
    const item = model.getItem(path);
    const directory = item?.isDirectory() === true ? (item as FileTreeDirectoryHandle) : undefined;
    return directory?.isExpanded() === true;
  });
}

function ancestorDirectories(path: string): string[] {
  const segments = path.split('/');
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join('/'));
}

export function isFolderEntryVisible(path: string, collapsedDirectories: ReadonlySet<string>) {
  return ancestorDirectories(path).every((directory) => !collapsedDirectories.has(directory));
}

export function folderFileViewKey(path: string | undefined, loading: boolean): string {
  return `${path ?? 'empty'}:${loading ? 'loading' : 'loaded'}`;
}

export function shouldApplyFolderFocusRequest(
  requestId: number | undefined,
  consumedRequestId: number | undefined,
): boolean {
  return requestId !== undefined && requestId !== consumedRequestId;
}

export function isProgrammaticFolderSelection(
  selectedPath: string,
  programmaticPath: string | undefined,
): boolean {
  return selectedPath === programmaticPath;
}

export function FolderBrowser({
  authority,
  entries,
  treeStatus,
  treeComplete = true,
  treeLoading = !treeComplete,
  loadFile,
  loadPreviewUrl,
  downloadFile,
  onLoadFailed,
  navigation,
  rendererOrigin,
  resolution,
  review,
}: FolderBrowserProps) {
  const controls = useViewerControls();
  const { fileEntriesByPath, filePaths, firstFile, paths } = useMemo(() => {
    const nextPaths: string[] = [];
    const nextFilePaths = new Set<string>();
    const nextFileEntriesByPath = new Map<string, Extract<FolderEntry, { kind: 'file' }>>();
    let nextFirstFile: Extract<FolderEntry, { kind: 'file' }> | undefined;
    for (const entry of entries) {
      nextPaths.push(entry.kind === 'directory' ? `${entry.path}/` : entry.path);
      if (entry.kind !== 'file') continue;
      nextFirstFile ??= entry;
      nextFilePaths.add(entry.path);
      nextFileEntriesByPath.set(entry.path, entry);
    }
    return {
      fileEntriesByPath: nextFileEntriesByPath,
      filePaths: nextFilePaths,
      firstFile: nextFirstFile,
      paths: nextPaths,
    };
  }, [entries]);
  const defaultPath =
    controls === undefined
      ? firstFile?.path
      : folderDefaultPath(filePaths, firstFile?.path, entries.at(-1)?.path, treeComplete);
  const filePathsRef = useRef(filePaths);
  // oxlint-disable-next-line react/refs -- The existing callbacks read current values through this ref without changing their identity.
  filePathsRef.current = filePaths;
  const focusRequestId = review?.focusRequestId;
  const consumedFocusRequestIdRef = useRef<number | undefined>(undefined);
  const onSelectFileRef = useRef(review?.onSelectFile);
  // oxlint-disable-next-line react/refs -- The existing callbacks read current values through this ref without changing their identity.
  onSelectFileRef.current = review?.onSelectFile;
  const programmaticSelectionPathRef = useRef<string | undefined>(undefined);
  const treeMountedRef = useRef(false);
  const [selectedPath, setSelectedPath] = useState(
    () => readSelectedFilePath(treeComplete ? filePaths : undefined) ?? defaultPath,
  );
  useEffect(() => {
    if (selectedPath !== undefined) return;
    const next = readSelectedFilePath(filePaths) ?? defaultPath;
    // oxlint-disable-next-line react/set-state-in-effect -- Restore the saved selection after the tree entries become available.
    if (next !== undefined) setSelectedPath(next);
  }, [defaultPath, filePaths, selectedPath]);
  const selected = selectedPath === undefined ? undefined : fileEntriesByPath.get(selectedPath);
  const [loadedFile, setLoadedFile] = useState<{
    readonly path?: string | undefined;
    readonly content: ArtifactFileContent;
  }>(() => {
    if (selected === undefined) return { content: { status: 'loading' } };
    const renderer = selectRenderer(selected.mediaType, rendererOrigin, selected.path);
    const immediatelyReady =
      renderer.kind === 'download' && !supportsSourceView(selected.mediaType, selected.path);
    return {
      path: selected.path,
      content: { status: immediatelyReady ? 'ready' : 'loading' },
    };
  });
  const [treeSearchOpen, setTreeSearchOpen] = useState(false);
  const [discussionSearchOpen, setDiscussionSearchOpen] = useState(false);
  const [threadFilter, setThreadFilter] = useState<ReviewThreadFilter>('all');
  const sidebarOpen = review?.sidebarOpen ?? navigation?.sidebarOpen ?? true;
  const toggleSidebar = review?.onSidebarToggle ?? navigation?.onSidebarToggle;
  const sidebarControlsId =
    review?.sidebarControlsId ?? navigation?.sidebarControlsId ?? 'folder-browser-sidebar-content';
  const restoredExpandedPaths = useMemo(() => readExpandedTreePaths(paths), [paths]);
  const appliedPathsRef = useRef(paths);
  // A folder link's fragment applies only to the render that the link opened.
  const [linkedFragment, setLinkedFragment] = useState<
    { readonly path: string; readonly fragment: string } | undefined
  >(undefined);
  const closeSidebarRef = useRef(() => {});
  // oxlint-disable-next-line react/refs -- The tree model keeps its first selection handler, so the handler reads the current sidebar state here.
  closeSidebarRef.current = () => {
    if (sidebarOpen) toggleSidebar?.();
  };
  const handleSelectionChange = useCallback((selectedPaths: readonly string[]) => {
    const nextFile = Array.from(selectedPaths)
      .toReversed()
      .find((path) => filePathsRef.current.has(path));
    if (nextFile === undefined) return;
    if (isProgrammaticFolderSelection(nextFile, programmaticSelectionPathRef.current)) {
      programmaticSelectionPathRef.current = undefined;
    } else if (treeMountedRef.current) {
      onSelectFileRef.current?.(nextFile);
      setLinkedFragment(undefined);
    }
    setSelectedPath(nextFile);
    if (treeMountedRef.current && isPhone()) closeSidebarRef.current();
  }, []);
  // A link inside rendered folder HTML selects its target like a tree click.
  const openLinkedPath = useCallback((path: string, fragment: string) => {
    if (!filePathsRef.current.has(path)) return;
    onSelectFileRef.current?.(path);
    setLinkedFragment(fragment === '' ? undefined : { path, fragment });
    setSelectedPath(path);
  }, []);
  const { model } = useFileTree({
    density: 'default',
    ...(isPhone() ? { itemHeight: 44 } : {}),
    fileTreeSearchMode: 'expand-matches',
    icons: { colored: false, set: 'complete' },
    initialExpansion: restoredExpandedPaths === null ? 'open' : 'closed',
    ...(restoredExpandedPaths === null ? {} : { initialExpandedPaths: restoredExpandedPaths }),
    ...(selectedPath === undefined || !filePaths.has(selectedPath)
      ? {}
      : { initialSelectedPaths: [selectedPath] }),
    paths,
    search: true,
    searchBlurBehavior: 'close',
    unsafeCSS: `
      [data-file-tree-search-container][data-open="false"] { display: none; }
      [data-file-tree-search-container][data-open="true"] {
        padding-top: 8px;
        margin-bottom: 4px;
      }
      [data-file-tree-search-input]:focus-visible {
        outline: none;
        box-shadow:
          0 0 0 2px var(--trees-bg),
          0 0 0 4px var(--line-strong);
      }
      :host(:has([data-file-tree-search-input]:focus-visible))
        [data-type="item"][data-item-focused="true"]::before {
        outline-color: transparent;
      }
      [data-file-tree-virtualized-scroll="true"] {
        padding-block: 8px 16px;
      }
    `,
    stickyFolders: true,
    onSelectionChange: handleSelectionChange,
  });

  const fileTree = (
    <FileTree
      aria-label="Folder contents"
      className="folder-browser-pierre-tree"
      model={model}
      onClick={(event) => {
        if (selectedPath === undefined || !isPhone()) return;
        // The open file is already selected, so the tree reports no change for a tap on it.
        const tapped = event.nativeEvent
          .composedPath()
          .some((node) => node instanceof HTMLElement && node.dataset.itemPath === selectedPath);
        if (tapped) closeSidebarRef.current();
      }}
    />
  );

  useEffect(() => {
    treeMountedRef.current = true;
  }, []);

  useEffect(() => {
    if (treeSearchOpen) model.openSearch();
    else model.closeSearch();
  }, [model, treeSearchOpen]);

  useEffect(() => {
    if (appliedPathsRef.current === paths) return;
    const availablePaths = new Set(paths);
    const expandedPaths = expandedTreePaths(appliedPathsRef.current, model).filter((path) =>
      availablePaths.has(path),
    );
    appliedPathsRef.current = paths;
    programmaticSelectionPathRef.current = selectedPath;
    model.resetPaths(paths, {
      initialExpandedPaths: expandedPaths,
      ...(selectedPath === undefined || !filePaths.has(selectedPath)
        ? {}
        : { initialSelectedPaths: [selectedPath] }),
    });
    try {
      window.sessionStorage.setItem(
        viewerSessionStorageKey('folder-tree'),
        JSON.stringify(expandedPaths),
      );
    } catch {
      // Session storage can be unavailable in privacy-restricted browser contexts.
    }
  }, [model, paths, selectedPath, filePaths]);

  useEffect(() => {
    if (selectedPath === undefined) return;
    programmaticSelectionPathRef.current = selectedPath;
    // Item selection is additive, so clear rows left from a link or review-thread selection.
    for (const path of model.getSelectedPaths()) {
      if (path !== selectedPath) model.getItem(path)?.deselect();
    }
    model.getItem(selectedPath)?.select();
    try {
      window.sessionStorage.setItem(viewerSessionStorageKey('folder-selected-file'), selectedPath);
    } catch {
      // Folder selection remains usable when browser storage is unavailable.
    }
  }, [model, selectedPath]);

  const previousSidebarOpenRef = useRef(sidebarOpen);

  useEffect(() => {
    const wasOpen = previousSidebarOpenRef.current;
    previousSidebarOpenRef.current = sidebarOpen;
    if (
      wasOpen ||
      !sidebarOpen ||
      toggleSidebar === undefined ||
      typeof window === 'undefined' ||
      !isPhone()
    )
      return;
    const frame = window.requestAnimationFrame(() => {
      // oxlint-disable-next-line unicorn/prefer-query-selector -- The caller can pass an empty ID or a null character, which CSS.escape cannot preserve in an ID selector.
      const sidebar = document.getElementById(sidebarControlsId);
      const target = sidebar?.querySelector<HTMLElement>('.review-sidebar-close, button, input');
      target?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [sidebarControlsId, sidebarOpen, toggleSidebar]);

  useEffect(() => {
    let visibleCount = model.getVisibleCount();
    let pending = false;
    let timeout: number | undefined;
    const persistExpansion = () => {
      pending = false;
      timeout = undefined;
      try {
        window.sessionStorage.setItem(
          viewerSessionStorageKey('folder-tree'),
          JSON.stringify(expandedTreePaths(paths, model)),
        );
      } catch {
        // Session storage can be unavailable in privacy-restricted browser contexts.
      }
    };
    const scheduleExpansionPersistence = () => {
      const nextVisibleCount = model.getVisibleCount();
      const expansionChanged = nextVisibleCount !== visibleCount;
      visibleCount = nextVisibleCount;
      if (model.isSearchOpen()) {
        pending = false;
        if (timeout !== undefined) window.clearTimeout(timeout);
        timeout = undefined;
        return;
      }
      if (!expansionChanged) return;
      pending = true;
      if (timeout !== undefined) window.clearTimeout(timeout);
      timeout = window.setTimeout(persistExpansion, 150);
    };
    const unsubscribe = model.subscribe(scheduleExpansionPersistence);
    return () => {
      unsubscribe();
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (pending) persistExpansion();
    };
  }, [model, paths]);

  useEffect(() => {
    if (!treeComplete || selectedPath === undefined || filePaths.has(selectedPath)) return;
    // oxlint-disable-next-line react/set-state-in-effect -- Replace a stale selection only after the full tree has loaded.
    setSelectedPath(defaultPath);
  }, [filePaths, defaultPath, selectedPath, treeComplete]);

  useEffect(() => {
    if (!shouldApplyFolderFocusRequest(focusRequestId, consumedFocusRequestIdRef.current)) return;
    const path = review?.threads.find((thread) => thread.threadId === review.activeThreadId)?.anchor
      .path;
    if (path === undefined || !filePaths.has(path)) return;
    consumedFocusRequestIdRef.current = focusRequestId;
    if (path !== selectedPath) {
      // oxlint-disable-next-line react/set-state-in-effect -- Select the folder entry requested by the discussion view.
      setSelectedPath(path);
      programmaticSelectionPathRef.current = path;
      model.getItem(path)?.select();
    }
  }, [filePaths, focusRequestId, model, review?.activeThreadId, review?.threads, selectedPath]);

  useEffect(() => {
    if (selected === undefined) return;
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- Replace the previous file with loading state before the next fetch settles.
    setLoadedFile({ path: selected.path, content: { status: 'loading' } });
    const renderer = selectRenderer(selected.mediaType, rendererOrigin, selected.path);
    const sourceView = supportsSourceView(selected.mediaType, selected.path);
    if (renderer.kind === 'download' && !sourceView) {
      setLoadedFile({ path: selected.path, content: { status: 'ready' } });
      return () => controller.abort();
    }
    const remote =
      loadPreviewUrl !== undefined &&
      usesPreviewUrl(renderer) &&
      (renderer.kind !== 'image' || selected.byteCount > MAX_IMAGE_PREVIEW_BYTES)
        ? loadPreviewUrl(selected.path)
        : undefined;
    if (remote !== undefined) {
      setLoadedFile({
        path: selected.path,
        content: { status: 'ready', previewUrl: remote },
      });
      // The browser loads this URL itself and does not report a refusal.
      onLoadFailed?.();
      return () => controller.abort();
    }
    if (!requiresClientBytes(renderer) && renderer.kind !== 'image' && !sourceView) {
      setLoadedFile({ path: selected.path, content: { status: 'ready' } });
      return () => controller.abort();
    }
    // oxlint-disable-next-line promise/prefer-catch -- The rejection handler must run only when the original promise rejects.
    void loadFile(selected.path, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) {
          setLoadedFile({
            path: selected.path,
            content: { status: 'ready', bytes: value },
          });
        }

        return undefined;
      },
      () => {
        if (!controller.signal.aborted) {
          setLoadedFile({ path: selected.path, content: { status: 'failed' } });
          onLoadFailed?.();
        }
      },
    );
    return () => controller.abort();
  }, [loadFile, loadPreviewUrl, onLoadFailed, rendererOrigin, selected]);

  const fileContent: ArtifactFileContent =
    loadedFile.path === selected?.path ? loadedFile.content : { status: 'loading' };

  const selectedAnchor: CommentAnchor | undefined =
    selected === undefined || review === undefined || !review.canCreateThread
      ? undefined
      : { revisionId: review.revisionId, path: selected.path, kind: 'file' };

  const folderSidebarOpen = sidebarOpen;

  return (
    <section aria-label="Folder browser" className="folder-browser">
      {controls && toggleSidebar ? (
        <ViewerSidebarLauncher
          controlsId={sidebarControlsId}
          files
          discussion={review !== undefined}
          mode={review?.mode ?? 'tree'}
          open={sidebarOpen}
          onToggle={toggleSidebar}
          onModeChange={review?.onModeChange}
        />
      ) : null}
      <ViewerSidebarSplit
        onClose={() => closeSidebarRef.current()}
        className={
          review ? 'folder-browser-sidebar-split-review' : 'folder-browser-sidebar-split-tree'
        }
        content={
          <div className="folder-browser-preview">
            <div className="folder-browser-content">
              {selected === undefined ? (
                <FileView
                  fileName={resolution?.artifact.name ?? 'Folder'}
                  toolbar={{ formatLabel: 'Folder' }}
                  onOpenSidebar={toggleSidebar}
                  sidebarControlsId={sidebarControlsId}
                  sidebarOpen={sidebarOpen}
                  sidebarLabel="folder files sidebar"
                  preview={
                    entries.length === 0 && treeLoading ? (
                      <ArtifactLoadingState label="Opening artifact…" />
                    ) : (
                      <section aria-label="Folder files" className="viewer-folder-listing">
                        <h1>Files</h1>
                        {entries.length === 0 ? (
                          <p>
                            {treeComplete
                              ? 'This folder is empty.'
                              : (treeStatus ?? 'Loading files…')}
                          </p>
                        ) : (
                          <ul>
                            {entries.map((entry) => (
                              <li key={entry.path}>
                                {entry.kind === 'directory' ? (
                                  <span className="viewer-folder-directory">{entry.path}/</span>
                                ) : (
                                  <button
                                    onClick={() => {
                                      setSelectedPath(entry.path);
                                      review?.onSelectFile?.(entry.path);
                                    }}
                                    type="button"
                                  >
                                    {entry.path}
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </section>
                    )
                  }
                />
              ) : (
                <ArtifactFileView
                  capabilities={{
                    ...(downloadFile === undefined
                      ? {}
                      : { download: () => downloadFile(selected.path) }),
                    ...(authority === undefined ||
                    resolution === undefined ||
                    rendererOrigin === undefined
                      ? {}
                      : {
                          isolatedHtml: {
                            origin: rendererOrigin,
                            render: (renderer, theme) => (
                              <div className="artifact-surface artifact-html">
                                <RendererFrame
                                  authority={authority}
                                  fragment={
                                    linkedFragment?.path === selected.path
                                      ? linkedFragment.fragment
                                      : undefined
                                  }
                                  onOpenPath={openLinkedPath}
                                  onUnavailable={onLoadFailed}
                                  path={selected.path}
                                  renderer={renderer}
                                  resolution={resolution}
                                  theme={theme}
                                />
                              </div>
                            ),
                          },
                        }),
                  }}
                  content={fileContent}
                  file={{
                    id: folderFileViewKey(selected.path, fileContent.status === 'loading'),
                    mediaType: selected.mediaType,
                    name: selected.path,
                  }}
                  {...(review === undefined
                    ? {}
                    : {
                        review: {
                          canCreateThread: review.canCreateThread,
                          revisionId: review.revisionId,
                          path: selected.path,
                          activeThreadId: review.activeThreadId,
                          focusLine: review.focusLine,
                          focusRequestId: review.focusRequestId,
                          threads: review.threads,
                          onCreateThread: review.onCreateThread,
                          onDeletePost: review.onDeletePost,
                          onEditPost: review.onEditPost,
                          onSelectThread: review.onSelectThread,
                          saving: review.saving,
                        },
                      })}
                  {...(toggleSidebar === undefined
                    ? {}
                    : {
                        sidebar: {
                          controlsId: sidebarControlsId,
                          label:
                            review === undefined
                              ? 'folder files sidebar'
                              : 'folder tree and discussions sidebar',
                          onToggle: toggleSidebar,
                          open: sidebarOpen,
                        },
                      })}
                />
              )}
            </div>
          </div>
        }
        sidebarOpen={folderSidebarOpen}
        sidebar={
          <aside className="folder-browser-tree">
            {review !== undefined || navigation !== undefined ? (
              <div
                className="folder-browser-sidebar-content"
                hidden={!sidebarOpen}
                id={sidebarControlsId}
              >
                <ReviewSidebarToolbar
                  discussionCount={review?.threads.length}
                  filesOnly={navigation !== undefined}
                  mode={review?.mode}
                  onModeChange={review?.onModeChange}
                  onSearchToggle={() =>
                    review?.mode === 'discussion'
                      ? setDiscussionSearchOpen((open) => !open)
                      : setTreeSearchOpen((open) => !open)
                  }
                  onClose={toggleSidebar}
                  searchLabel={
                    review?.mode === 'discussion' ? 'Search discussions' : 'Search files'
                  }
                  searchOpen={review?.mode === 'discussion' ? discussionSearchOpen : treeSearchOpen}
                  {...(review?.mode === 'discussion'
                    ? { threadFilter, onThreadFilterChange: setThreadFilter }
                    : {})}
                />
                {review !== undefined ? (
                  <>
                    <div
                      className="folder-browser-sidebar-pane"
                      hidden={review.mode !== 'discussion'}
                    >
                      <DiscussionPanel
                        activeThreadId={review.activeThreadId}
                        error={review.error}
                        loading={review.loading}
                        loadingOlder={review.loadingOlder}
                        nextCursor={review.nextCursor}
                        {...(review.onLoadOlder === undefined
                          ? {}
                          : { onLoadOlder: review.onLoadOlder })}
                        newAnchor={selectedAnchor}
                        onCreateThread={review.onCreateThread}
                        onDeletePost={review.onDeletePost}
                        onEditPost={review.onEditPost}
                        onReply={review.onReply}
                        onModeratePost={review.onModeratePost}
                        onNavigateToThread={review.onNavigateToThread}
                        onSelectThread={review.onSelectThread}
                        onSetThreadStatus={review.onSetThreadStatus}
                        moderator={review.moderator}
                        saving={review.saving}
                        selectedPath={selectedPath}
                        onSearchToggle={() => setDiscussionSearchOpen((open) => !open)}
                        searchOpen={discussionSearchOpen}
                        showToolbar={false}
                        threadFilter={threadFilter}
                        onThreadFilterChange={setThreadFilter}
                        threads={review.threads}
                      />
                    </div>
                    <div
                      className="folder-browser-sidebar-pane"
                      hidden={review.mode === 'discussion'}
                    >
                      {fileTree}
                    </div>
                  </>
                ) : (
                  fileTree
                )}
              </div>
            ) : (
              fileTree
            )}
            {treeStatus && sidebarOpen && review?.mode !== 'discussion' ? (
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Keep the existing live region and its layout without native output element behavior.
              <div className="folder-tree-status" role="status">
                {treeStatus}
              </div>
            ) : null}
          </aside>
        }
      />
    </section>
  );
}
