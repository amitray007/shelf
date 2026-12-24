import { Button } from '@cloudflare/kumo/components/button';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/ChatCircleDots';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { CopyIcon } from '@phosphor-icons/react/Copy';
import { GearSixIcon } from '@phosphor-icons/react/GearSix';
import { ListNumbersIcon } from '@phosphor-icons/react/ListNumbers';
import { SidebarSimpleIcon } from '@phosphor-icons/react/SidebarSimple';
import { TextAlignLeftIcon } from '@phosphor-icons/react/TextAlignLeft';
import type { LineAnnotation, SelectedLineRange } from '@pierre/diffs';
import type { FileContents, FileOptions, FileProps } from '@pierre/diffs/react';
import type { CommentAnchor, CommentThread } from '@shelf/contracts';
import {
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ArtifactLoadingState } from './boot-views.js';
import { formatFileDisplayName } from './format.js';
import { lazyModule } from './lazy-module.js';
import type { HtmlPreviewTheme } from './renderer-frame.js';
import { ReviewComposer } from './review/discussion-panel.js';
import { InlineSourceThread, type InlineSourceThreadData } from './review/inline-source-thread.js';
import { SourceExcerptNotice, sourceExcerpt } from './source-excerpt.js';
import { useViewerControls, ViewerToolbarContent } from './viewer-controls.js';

type SourceLineAnnotationMetadata =
  | { readonly kind?: 'label'; readonly label: string }
  | {
      readonly expanded: boolean;
      readonly kind: 'threads';
      readonly label: string;
      readonly participantPosts: InlineSourceThreadData['participantPosts'];
      readonly posts: InlineSourceThreadData['posts'];
    }
  | {
      readonly kind: 'composer';
      readonly label: string;
      readonly selection: SelectedLineRange;
    };
export type SourceLineAnnotation = LineAnnotation<SourceLineAnnotationMetadata>;

interface SourceThreadGroup {
  readonly lineNumber: number;
  readonly threads: readonly CommentThread[];
}

export interface FileReviewProps {
  readonly canCreateThread: boolean;
  readonly revisionId: string;
  readonly path?: string;
  readonly activeThreadId?: string | undefined;
  readonly focusLine?: number | undefined;
  readonly focusRequestId?: number | undefined;
  readonly threads: readonly CommentThread[];
  readonly onCreateThread: (anchor: CommentAnchor, body: string) => Promise<void>;
  readonly onEditPost?: ((postId: string, body: string) => Promise<void>) | undefined;
  readonly onDeletePost?: ((postId: string) => Promise<void>) | undefined;
  readonly saving?: boolean | undefined;
  readonly onSelectThread: (threadId: string) => void;
}

export function groupSourceThreadsByLine(
  threads: readonly CommentThread[],
  fileName: string,
): readonly SourceThreadGroup[] {
  const grouped = new Map<number, CommentThread[]>();
  for (const thread of threads) {
    if (thread.posts.length === 0) continue;
    const lineNumber = thread.anchor.startLine;
    if (
      lineNumber === undefined ||
      (thread.anchor.path !== undefined && thread.anchor.path !== fileName)
    ) {
      continue;
    }
    const lineThreads = grouped.get(lineNumber) ?? [];
    lineThreads.push(thread);
    grouped.set(lineNumber, lineThreads);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left - right)
    .map(([lineNumber, lineThreads]) => ({ lineNumber, threads: lineThreads }));
}

const PierreFile = lazyModule(
  async () => {
    const module = await import('@pierre/diffs/react');
    return module.File as ComponentType<FileProps<SourceLineAnnotationMetadata>>;
  },
  <FileLoadingState />,
);

function pierreSourceCSS(fontSize: number): string {
  return `
:host {
  --diffs-bg: var(--canvas);
  --diffs-bg-context-override: var(--canvas);
  --diffs-bg-context-gutter-override: var(--surface);
  --diffs-bg-hover-override: var(--surface);
  --diffs-bg-selection-override: color-mix(in srgb, var(--action) 18%, var(--canvas));
  --diffs-fg: var(--text);
  --diffs-fg-number-override: var(--text-muted);
  --diffs-font-family: "Geist Mono Variable", ui-monospace, monospace;
  --diffs-font-size: ${fontSize}px;
  --diffs-line-height: 1.65;
  --diffs-tab-size: 2;
}

[data-utility-button] {
  border: 1px solid color-mix(in srgb, var(--text) 82%, var(--rule-strong));
  border-radius: 4px;
  background: var(--text);
  color: var(--canvas);
  box-shadow: 0 1px 3px rgb(0 0 0 / 22%);
}

[data-utility-button]:hover {
  background: var(--text-subtle);
}
`;
}

export type FileViewMode = 'preview' | 'source';

type LineHoverHighlight = 'disabled' | 'both' | 'number' | 'line';

export interface SourceViewSettings {
  readonly annotations: boolean;
  readonly comments: boolean;
  readonly enableGutterUtility: boolean;
  readonly enableLineSelection: boolean;
  readonly keyboardNavigation: boolean;
  readonly lineHoverHighlight: LineHoverHighlight;
  readonly lineNumbers: boolean;
  readonly maxTokenizeLength: number;
  readonly maxTokenizeLineLength: number;
  readonly fontSize: number;
  readonly stickyHeader: boolean;
  readonly tokenInteractions: boolean;
  readonly wrap: boolean;
}

export const DEFAULT_SOURCE_VIEW_SETTINGS: SourceViewSettings = {
  annotations: true,
  comments: true,
  enableGutterUtility: true,
  enableLineSelection: true,
  keyboardNavigation: true,
  lineHoverHighlight: 'line',
  lineNumbers: true,
  maxTokenizeLength: 100_000,
  maxTokenizeLineLength: 1_000,
  fontSize: 13,
  stickyHeader: true,
  tokenInteractions: true,
  wrap: true,
};

export function sourceCommentsVisible(
  settings: Pick<SourceViewSettings, 'annotations' | 'comments'>,
): boolean {
  return settings.comments && settings.annotations;
}

export function sourceLineSelectionEnabled(settings: SourceViewSettings): boolean {
  return settings.enableLineSelection && sourceCommentsVisible(settings);
}

export function toggleSourceComments(settings: SourceViewSettings): SourceViewSettings {
  if (sourceCommentsVisible(settings)) return { ...settings, comments: false };
  return { ...settings, annotations: true, comments: true };
}

export function viewerSessionStorageKey(namespace: string, context = ''): string {
  if (typeof window === 'undefined') return `shelf:${namespace}:server`;
  const storageContext = `${window.location.origin}${window.location.pathname}${window.location.search}${context === '' ? '' : `\u0000${context}`}`;
  let hash = 2_166_136_261;
  for (const character of storageContext) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return `shelf:${namespace}:${(hash >>> 0).toString(36)}`;
}

function readFileViewMode(
  fileName: string,
  hasPreview: boolean,
  hasSource: boolean,
  defaultMode: FileViewMode | undefined,
): FileViewMode {
  const fallback =
    defaultMode === 'source' && hasSource
      ? 'source'
      : defaultMode === 'preview' && hasPreview
        ? 'preview'
        : hasPreview
          ? 'preview'
          : 'source';
  if (typeof window === 'undefined') return fallback;
  try {
    const value = window.sessionStorage.getItem(
      viewerSessionStorageKey('file-view-mode', fileName),
    );
    if (value === 'source' && hasSource) return value;
    if (value === 'preview' && hasPreview) return value;
  } catch {
    // View state remains usable when browser storage is unavailable.
  }
  return fallback;
}

function readSourceViewSettings(): SourceViewSettings {
  if (typeof window === 'undefined') return DEFAULT_SOURCE_VIEW_SETTINGS;
  try {
    const value = JSON.parse(
      window.sessionStorage.getItem(viewerSessionStorageKey('source-settings')) ?? 'null',
    ) as Partial<SourceViewSettings> | null;
    if (value === null || typeof value !== 'object') return DEFAULT_SOURCE_VIEW_SETTINGS;
    const lineHoverHighlight =
      value.lineHoverHighlight === 'disabled' ||
      value.lineHoverHighlight === 'both' ||
      value.lineHoverHighlight === 'number' ||
      value.lineHoverHighlight === 'line'
        ? value.lineHoverHighlight
        : DEFAULT_SOURCE_VIEW_SETTINGS.lineHoverHighlight;
    const numberSetting = (candidate: unknown, fallback: number, min: number, max: number) =>
      typeof candidate === 'number' && Number.isFinite(candidate)
        ? Math.min(max, Math.max(min, candidate))
        : fallback;
    return {
      ...DEFAULT_SOURCE_VIEW_SETTINGS,
      ...value,
      annotations: value.annotations !== false,
      comments: value.comments !== false,
      enableGutterUtility: value.enableGutterUtility !== false,
      enableLineSelection: value.enableLineSelection !== false,
      keyboardNavigation: value.keyboardNavigation !== false,
      lineHoverHighlight,
      lineNumbers: value.lineNumbers !== false,
      maxTokenizeLength: numberSetting(
        value.maxTokenizeLength,
        DEFAULT_SOURCE_VIEW_SETTINGS.maxTokenizeLength,
        10_000,
        2_000_000,
      ),
      maxTokenizeLineLength: numberSetting(
        value.maxTokenizeLineLength,
        DEFAULT_SOURCE_VIEW_SETTINGS.maxTokenizeLineLength,
        256,
        100_000,
      ),
      fontSize: numberSetting(value.fontSize, DEFAULT_SOURCE_VIEW_SETTINGS.fontSize, 11, 18),
      stickyHeader: value.stickyHeader !== false,
      tokenInteractions: value.tokenInteractions !== false,
      wrap: value.wrap !== false,
    };
  } catch {
    return DEFAULT_SOURCE_VIEW_SETTINGS;
  }
}

export function decodeFileSource(bytes: ArrayBuffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function formatJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function PierreCode({
  fileName,
  lineNumbers,
  lineAnnotations,
  onAnnotationToggle,
  onAddComment,
  onCancelInlineComment,
  onCreateInlineComment,
  onDeletePost,
  onEditPost,
  onLineSelectionChange,
  saving,
  selectedLines,
  settings,
  source,
  focusLine,
  focusRequestId,
  wrap,
}: {
  readonly fileName: string;
  readonly lineNumbers: boolean;
  readonly lineAnnotations?: readonly SourceLineAnnotation[];
  readonly onAnnotationToggle?: ((lineNumber: number) => void) | undefined;
  readonly onAddComment?: ((range: SelectedLineRange) => void) | undefined;
  readonly onCancelInlineComment?: (() => void) | undefined;
  readonly onCreateInlineComment?:
    | ((range: SelectedLineRange, body: string) => Promise<void>)
    | undefined;
  readonly onDeletePost?: ((postId: string) => Promise<void>) | undefined;
  readonly onEditPost?: ((postId: string, body: string) => Promise<void>) | undefined;
  readonly onLineSelectionChange?: ((range: SelectedLineRange | null) => void) | undefined;
  readonly saving?: boolean | undefined;
  readonly selectedLines?: SelectedLineRange | null;
  readonly settings?: SourceViewSettings;
  readonly source: string;
  readonly focusLine?: number | undefined;
  readonly focusRequestId?: number | undefined;
  readonly wrap: boolean;
}) {
  const highlightLimit =
    settings?.maxTokenizeLength ?? DEFAULT_SOURCE_VIEW_SETTINGS.maxTokenizeLength;
  // Pierre compares its own limit with the line count, so the character limit applies here.
  const highlighted = source.length <= highlightLimit;
  const file = useMemo<FileContents>(
    () => ({ name: fileName, contents: source, ...(highlighted ? {} : { lang: 'text' as const }) }),
    [fileName, highlighted, source],
  );
  const options = useMemo<FileOptions<SourceLineAnnotationMetadata>>(
    () => ({
      disableFileHeader: true,
      disableLineNumbers: !lineNumbers,
      overflow: wrap ? ('wrap' as const) : ('scroll' as const),
      theme: 'github-dark',
      themeType: 'dark' as const,
      unsafeCSS: pierreSourceCSS(settings?.fontSize ?? DEFAULT_SOURCE_VIEW_SETTINGS.fontSize),
      ...(settings === undefined
        ? {}
        : {
            enableGutterUtility: settings.enableGutterUtility && onAddComment !== undefined,
            enableLineSelection: sourceLineSelectionEnabled(settings),
            enableTokenInteractionsOnWhitespace: settings.tokenInteractions,
            lineHoverHighlight: settings.lineHoverHighlight,
            stickyHeader: settings.stickyHeader,
            tokenizeMaxLength: settings.maxTokenizeLength,
            tokenizeMaxLineLength: settings.maxTokenizeLineLength,
            ...(onAddComment !== undefined ? { onGutterUtilityClick: onAddComment } : {}),
            ...(onLineSelectionChange === undefined ? {} : { onLineSelectionChange }),
            ...(focusLine === undefined
              ? {}
              : {
                  onPostRender: (_node, instance) => {
                    // A navigation request gets a fresh active-line write even when
                    // the target line is unchanged, so repeated Line links re-center it.
                    if (focusRequestId !== undefined) instance.setEditorActiveLine(null);
                    instance.setEditorActiveLine(focusLine);
                    const container = _node.shadowRoot;
                    if (container === null) return;
                    const revealLine = () => {
                      container
                        .querySelector<HTMLElement>(`[data-line="${focusLine}"]`)
                        ?.scrollIntoView({ block: 'center', behavior: 'auto' });
                    };
                    if (typeof window === 'undefined') revealLine();
                    else window.requestAnimationFrame(revealLine);
                  },
                }),
          }),
    }),
    [focusLine, focusRequestId, lineNumbers, onAddComment, onLineSelectionChange, settings, wrap],
  );
  const mutableLineAnnotations = useMemo(
    () => (lineAnnotations === undefined ? undefined : [...lineAnnotations]),
    [lineAnnotations],
  );

  const annotationProps =
    mutableLineAnnotations !== undefined && mutableLineAnnotations.length > 0
      ? {
          lineAnnotations: mutableLineAnnotations,
          renderAnnotation: (annotation: SourceLineAnnotation) => {
            const metadata = annotation.metadata;
            if (metadata?.kind === 'composer' && onCreateInlineComment !== undefined) {
              return (
                <div className="pierre-inline-composer">
                  <div className="pierre-inline-composer-heading">
                    <span>
                      {metadata.selection.start === metadata.selection.end
                        ? `Comment on line ${metadata.selection.start}`
                        : `Comment on lines ${metadata.selection.start}–${metadata.selection.end}`}
                    </span>
                    <button
                      aria-label="Cancel comment draft"
                      onClick={onCancelInlineComment}
                      type="button"
                    >
                      Cancel
                    </button>
                  </div>
                  <ReviewComposer
                    autoFocus
                    docked
                    onSubmit={(body) => onCreateInlineComment(metadata.selection, body)}
                    placeholder="Leave a comment…"
                  />
                </div>
              );
            }
            if (metadata?.kind === 'threads') {
              return (
                <InlineSourceThread
                  data={metadata}
                  lineNumber={annotation.lineNumber}
                  onAnnotationToggle={() => onAnnotationToggle?.(annotation.lineNumber)}
                  onDeletePost={onDeletePost}
                  onEditPost={onEditPost}
                  saving={saving}
                />
              );
            }
            return (
              <span className="pierre-line-annotation">
                {metadata?.label ?? `Line ${annotation.lineNumber}`}
              </span>
            );
          },
        }
      : {};
  const selectionProps =
    settings !== undefined && sourceLineSelectionEnabled(settings)
      ? { selectedLines: selectedLines ?? null }
      : { selectedLines: null };

  return <PierreFile file={file} options={options} {...annotationProps} {...selectionProps} />;
}

export function CodeView({
  download,
  fileName = 'source.txt',
  label,
  source,
}: {
  readonly download?: React.ReactNode | undefined;
  readonly fileName?: string | undefined;
  readonly label: string;
  readonly source: string;
}) {
  const excerpt = useMemo(() => sourceExcerpt(source), [source]);
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to focus and scroll this preview region.
    <section aria-label={label} className="artifact-surface artifact-code" tabIndex={0}>
      <SourceExcerptNotice download={download} excerpt={excerpt} />
      <PierreCode fileName={fileName} lineNumbers={false} source={excerpt.text} wrap={false} />
    </section>
  );
}

export function SourceView({
  // oxlint-disable-next-line react/no-object-type-as-default-prop -- Keep the current per-render fallback and its identity.
  annotations = [],
  download,
  fileName = 'source.txt',
  focusLine,
  focusRequestId,
  review,
  source,
}: {
  readonly annotations?: readonly SourceLineAnnotation[];
  readonly download?: React.ReactNode | undefined;
  readonly fileName?: string | undefined;
  readonly focusLine?: number | undefined;
  readonly focusRequestId?: number | undefined;
  readonly review?: FileReviewProps | undefined;
  readonly source: string;
}) {
  const [settings, setSettings] = useState<SourceViewSettings>(readSourceViewSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);
  const [expandedLineNumber, setExpandedLineNumber] = useState<number | undefined>();
  const commentsVisible = sourceCommentsVisible(settings);
  const createThread = review?.onCreateThread;
  const canCreateThread = review?.canCreateThread === true && createThread !== undefined;
  const inlineDraftOpen = selectedLines !== null;
  const settingsRef = useRef<HTMLDivElement>(null);
  const sourceContentRef = useRef<HTMLElement>(null);
  const excerpt = useMemo(() => sourceExcerpt(source), [source]);
  const { lineCount } = excerpt;
  const requestedFocusLine = focusLine ?? review?.focusLine;

  useEffect(() => {
    const sourceContent = sourceContentRef.current;
    if (sourceContent === null) return;

    const prepareScroller = () => {
      const scroller = Array.from(sourceContent.children).find(
        (child): child is HTMLElement =>
          child instanceof HTMLElement && child.localName === 'diffs-container',
      );
      if (scroller === undefined) return;
      scroller.tabIndex = 0;
      scroller.setAttribute('role', 'region');
      scroller.setAttribute('aria-label', `${formatFileDisplayName(fileName)} source`);
    };

    prepareScroller();
    const observer = new MutationObserver(prepareScroller);
    observer.observe(sourceContent, { childList: true });
    return () => observer.disconnect();
  }, [fileName]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        viewerSessionStorageKey('source-settings'),
        JSON.stringify(settings),
      );
    } catch {
      // Session storage can be unavailable in privacy-restricted browser contexts.
    }
  }, [settings]);

  useEffect(() => {
    if (!settingsOpen) return;
    const closeOnPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !settingsRef.current?.contains(event.target)) {
        setSettingsOpen(false);
      }
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setSettingsOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOnPointerDown);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnPointerDown);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [settingsOpen]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Clear the selection when line selection is turned off.
    if (!settings.enableLineSelection) setSelectedLines(null);
  }, [settings.enableLineSelection]);

  useEffect(() => {
    if (!commentsVisible) {
      // oxlint-disable-next-line react/set-state-in-effect -- Clear the expanded thread and line selection when comments are hidden.
      setSelectedLines(null);
      setExpandedLineNumber(undefined);
    }
  }, [commentsVisible]);

  useEffect(() => {
    if (!inlineDraftOpen) return;
    const discardInlineDraft = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedLines(null);
    };
    document.addEventListener('keydown', discardInlineDraft);
    return () => document.removeEventListener('keydown', discardInlineDraft);
  }, [inlineDraftOpen]);

  useEffect(() => {
    if (focusLine === undefined || !Number.isInteger(focusLine) || focusLine < 1) return;
    // oxlint-disable-next-line react/set-state-in-effect -- An external focus request reveals annotations before scrolling to the line.
    setSettings((current) =>
      sourceCommentsVisible(current) ? current : { ...current, annotations: true, comments: true },
    );
    setExpandedLineNumber(focusLine);
  }, [focusLine]);

  const updateSettings = <K extends keyof SourceViewSettings>(
    key: K,
    value: SourceViewSettings[K],
  ) => setSettings((current) => ({ ...current, [key]: value }));

  const copySource = async () => {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(source);
    } catch {
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const sourceThreadGroups = useMemo(
    () => groupSourceThreadsByLine(review?.threads ?? [], fileName),
    [fileName, review?.threads],
  );
  const toggleSourceAnnotation = (lineNumber: number) => {
    const closing = expandedLineNumber === lineNumber;
    if (closing) {
      const group = sourceThreadGroups.find((candidate) => candidate.lineNumber === lineNumber);
      if (
        review?.activeThreadId !== undefined &&
        group?.threads.some((thread) => thread.threadId === review.activeThreadId)
      ) {
        review.onSelectThread('');
      }
    }
    setExpandedLineNumber(closing ? undefined : lineNumber);
  };
  const annotationCount = annotations.length + sourceThreadGroups.length;
  const lineAnnotations = useMemo<readonly SourceLineAnnotation[]>(() => {
    const visibleAnnotations: SourceLineAnnotation[] = settings.annotations
      ? [
          ...annotations,
          ...(commentsVisible
            ? sourceThreadGroups.map(({ lineNumber, threads }) => {
                const posts = threads.flatMap((thread) => thread.posts);
                const participantPosts = [
                  ...new Map(posts.map((post) => [post.author.participantId, post])).values(),
                ];
                return {
                  lineNumber,
                  metadata: {
                    expanded: expandedLineNumber === lineNumber,
                    kind: 'threads' as const,
                    label: `${posts.length} ${posts.length === 1 ? 'comment' : 'comments'}`,
                    participantPosts,
                    posts,
                  },
                };
              })
            : []),
        ]
      : [];
    if (commentsVisible && canCreateThread && selectedLines !== null) {
      visibleAnnotations.push({
        lineNumber: selectedLines.end,
        metadata: {
          kind: 'composer',
          label: 'New comment',
          selection: selectedLines,
        },
      });
    }
    return visibleAnnotations.filter((annotation) => annotation.lineNumber <= lineCount);
  }, [
    annotations,
    expandedLineNumber,
    commentsVisible,
    canCreateThread,
    lineCount,
    selectedLines,
    settings.annotations,
    sourceThreadGroups,
  ]);

  const handleKeyboardNavigation = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!sourceLineSelectionEnabled(settings) || !settings.keyboardNavigation) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest('input, textarea') !== null) return;
    const currentLine = selectedLines?.end ?? 1;
    let nextLine: number | undefined;
    if (event.key === 'ArrowUp') nextLine = Math.max(1, currentLine - 1);
    if (event.key === 'ArrowDown') nextLine = Math.min(lineCount, currentLine + 1);
    if (event.key === 'Home') nextLine = 1;
    if (event.key === 'End') nextLine = lineCount;
    if (nextLine === undefined || nextLine === currentLine) return;
    event.preventDefault();
    setSelectedLines({ end: nextLine, start: nextLine });
  };

  return (
    <section aria-label="Artifact source" className="source-view">
      <ViewerToolbarContent>
        <div
          className={`source-view-toolbar${settings.stickyHeader ? ' source-view-toolbar-sticky' : ''}`}
        >
          <span className="source-view-label">Source</span>
          <div className="source-view-actions">
            <Button
              aria-label={settings.wrap ? 'Disable word wrap' : 'Enable word wrap'}
              aria-pressed={settings.wrap}
              icon={TextAlignLeftIcon}
              onClick={() => updateSettings('wrap', !settings.wrap)}
              size="sm"
              title={settings.wrap ? 'Disable word wrap' : 'Enable word wrap'}
              type="button"
              variant={settings.wrap ? 'secondary' : 'ghost'}
            >
              Wrap
            </Button>
            <Button
              aria-label={settings.lineNumbers ? 'Hide line numbers' : 'Show line numbers'}
              aria-pressed={settings.lineNumbers}
              icon={ListNumbersIcon}
              onClick={() => updateSettings('lineNumbers', !settings.lineNumbers)}
              size="sm"
              title={settings.lineNumbers ? 'Hide line numbers' : 'Show line numbers'}
              type="button"
              variant={settings.lineNumbers ? 'secondary' : 'ghost'}
            >
              Lines
            </Button>
            {review === undefined ? null : (
              <Button
                aria-label={commentsVisible ? 'Hide comments' : 'Show comments'}
                aria-pressed={commentsVisible}
                icon={ChatCircleDotsIcon}
                onClick={() => setSettings(toggleSourceComments)}
                size="sm"
                title={commentsVisible ? 'Hide comments' : 'Show comments'}
                type="button"
                variant={commentsVisible ? 'secondary' : 'ghost'}
              >
                Comments
              </Button>
            )}
            <Button
              aria-label={copied ? 'Copied source' : 'Copy source'}
              icon={copied ? CheckIcon : CopyIcon}
              onClick={() => void copySource()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <div className="source-view-settings" ref={settingsRef}>
              <Button
                aria-expanded={settingsOpen}
                aria-haspopup="dialog"
                aria-label="Source view settings"
                icon={GearSixIcon}
                onClick={() => setSettingsOpen((value) => !value)}
                size="sm"
                title="Source view settings"
                type="button"
                variant={settingsOpen ? 'secondary' : 'ghost'}
              />
              {settingsOpen ? (
                <div
                  aria-label="Source view settings"
                  className="source-view-settings-popover"
                  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The existing panel controls visibility and focus without native dialog behavior.
                  role="dialog"
                >
                  <div className="source-view-settings-heading">
                    <strong>Source view</strong>
                    <span>Saved for this session link</span>
                  </div>
                  <div className="source-view-settings-grid">
                    <label className="source-view-setting-field">
                      <span>Font size</span>
                      <select
                        onChange={(event) => updateSettings('fontSize', Number(event.target.value))}
                        value={settings.fontSize}
                      >
                        {[11, 12, 13, 14, 15, 16, 18].map((size) => (
                          <option key={size} value={size}>
                            {size}px
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="source-view-setting-field">
                      <span>Line hover</span>
                      <select
                        onChange={(event) =>
                          updateSettings(
                            'lineHoverHighlight',
                            event.target.value as LineHoverHighlight,
                          )
                        }
                        value={settings.lineHoverHighlight}
                      >
                        <option value="line">Line</option>
                        <option value="number">Number</option>
                        <option value="both">Line + number</option>
                        <option value="disabled">Off</option>
                      </select>
                    </label>
                    <label className="source-view-setting-field">
                      <span>Long lines</span>
                      <select
                        onChange={(event) =>
                          updateSettings('maxTokenizeLineLength', Number(event.target.value))
                        }
                        value={settings.maxTokenizeLineLength}
                      >
                        <option value={1000}>Default · 1k</option>
                        <option value={5000}>5k</option>
                        <option value={10000}>10k</option>
                        <option value={25000}>25k</option>
                      </select>
                    </label>
                    <label className="source-view-setting-field">
                      <span>File limit</span>
                      <select
                        onChange={(event) =>
                          updateSettings('maxTokenizeLength', Number(event.target.value))
                        }
                        value={settings.maxTokenizeLength}
                      >
                        <option value={100000}>Default · 100k</option>
                        <option value={250000}>250k</option>
                        <option value={500000}>500k</option>
                        <option value={1000000}>1m</option>
                      </select>
                    </label>
                  </div>
                  <div className="source-view-settings-section">
                    <span className="source-view-settings-section-label">Interaction</span>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.stickyHeader}
                        onChange={(event) => updateSettings('stickyHeader', event.target.checked)}
                        type="checkbox"
                      />
                      <span>Sticky file header</span>
                    </label>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.enableLineSelection}
                        onChange={(event) =>
                          updateSettings('enableLineSelection', event.target.checked)
                        }
                        type="checkbox"
                      />
                      <span>Line selection</span>
                    </label>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.keyboardNavigation}
                        disabled={!settings.enableLineSelection}
                        onChange={(event) =>
                          updateSettings('keyboardNavigation', event.target.checked)
                        }
                        type="checkbox"
                      />
                      <span>Keyboard navigation</span>
                    </label>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.enableGutterUtility}
                        disabled={!canCreateThread}
                        onChange={(event) =>
                          updateSettings('enableGutterUtility', event.target.checked)
                        }
                        type="checkbox"
                      />
                      <span>Gutter comment button {canCreateThread ? '' : '(unavailable)'}</span>
                    </label>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.tokenInteractions}
                        onChange={(event) =>
                          updateSettings('tokenInteractions', event.target.checked)
                        }
                        type="checkbox"
                      />
                      <span>Token interactions</span>
                    </label>
                    <label className="source-view-setting-toggle">
                      <input
                        checked={settings.annotations}
                        disabled={annotationCount === 0}
                        onChange={(event) => updateSettings('annotations', event.target.checked)}
                        type="checkbox"
                      />
                      <span>Annotations {annotationCount === 0 ? '(none available)' : ''}</span>
                    </label>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </ViewerToolbarContent>
      <SourceExcerptNotice download={download} excerpt={excerpt} />
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- The region handles focus or keyboard events for its existing controls. */}
      <section
        aria-label="Source code"
        className="source-view-content"
        onKeyDown={handleKeyboardNavigation}
        ref={sourceContentRef}
      >
        <PierreCode
          fileName={fileName}
          lineAnnotations={lineAnnotations}
          lineNumbers={settings.lineNumbers}
          onAddComment={canCreateThread && commentsVisible ? setSelectedLines : undefined}
          onAnnotationToggle={toggleSourceAnnotation}
          onCancelInlineComment={() => setSelectedLines(null)}
          onDeletePost={review?.onDeletePost}
          onEditPost={review?.onEditPost}
          onCreateInlineComment={
            canCreateThread && createThread !== undefined
              ? async (range, body) => {
                  await createThread(
                    {
                      revisionId: review.revisionId,
                      ...(review.path === undefined ? {} : { path: review.path }),
                      kind: 'range',
                      startLine: range.start,
                      endLine: range.end,
                    },
                    body,
                  );
                  setSelectedLines(null);
                }
              : undefined
          }
          onLineSelectionChange={
            sourceLineSelectionEnabled(settings) ? setSelectedLines : undefined
          }
          saving={review?.saving}
          selectedLines={selectedLines}
          settings={settings}
          source={excerpt.text}
          focusLine={
            requestedFocusLine !== undefined && requestedFocusLine > lineCount
              ? undefined
              : requestedFocusLine
          }
          focusRequestId={focusRequestId ?? review?.focusRequestId}
          wrap={settings.wrap}
        />
      </section>
    </section>
  );
}

export function FileLoadingState() {
  return <ArtifactLoadingState label="Opening artifact…" />;
}

export function FileView({
  annotations,
  defaultMode,
  header,
  fileName,
  focusLine,
  focusRequestId,
  preview,
  contentClassName,
  review,
  sidebarControlsId,
  sidebarLabel,
  sidebarOpen,
  onOpenSidebar,
  htmlPreview,
  toolbar,
  source,
}: {
  readonly annotations?: readonly SourceLineAnnotation[];
  readonly defaultMode?: FileViewMode | undefined;
  readonly header?: React.ReactNode;
  readonly fileName?: string | undefined;
  readonly focusLine?: number | undefined;
  readonly focusRequestId?: number | undefined;
  readonly preview?: React.ReactNode;
  readonly contentClassName?: string | undefined;
  readonly review?: FileReviewProps | undefined;
  readonly sidebarControlsId?: string | undefined;
  readonly sidebarLabel?: string | undefined;
  readonly sidebarOpen?: boolean | undefined;
  readonly onOpenSidebar?: (() => void) | undefined;
  readonly htmlPreview?: ((theme: HtmlPreviewTheme) => React.ReactNode) | undefined;
  /** Canonical file identity and actions used by every artifact surface. */
  readonly toolbar?:
    | {
        readonly formatLabel: string;
        readonly download?: React.ReactNode | undefined;
      }
    | undefined;
  readonly source?: string;
}) {
  const viewerControls = useViewerControls();
  const hasPreview = preview !== undefined || htmlPreview !== undefined;
  const hasContent = hasPreview || source !== undefined;
  const hasModes = hasPreview && source !== undefined;
  const [mode, setMode] = useState<FileViewMode>(() =>
    readFileViewMode(fileName ?? 'source.txt', hasPreview, source !== undefined, defaultMode),
  );
  const [htmlPreviewTheme, setHtmlPreviewTheme] = useState<HtmlPreviewTheme>('dark');
  const requestedFocusLine = focusLine ?? review?.focusLine;
  const requestedFocusRequestId = focusRequestId ?? review?.focusRequestId;
  const openSidebarButtonRef = useRef<HTMLButtonElement>(null);
  const previousSidebarOpenRef = useRef(sidebarOpen);
  const showSidebarToggle = sidebarOpen !== undefined && onOpenSidebar !== undefined;
  const sidebarToggleLabel = `${sidebarOpen ? 'Collapse' : 'Open'} ${sidebarLabel ?? 'review sidebar'}`;
  const hasArtifactToolbar = toolbar !== undefined;

  useEffect(() => {
    if (previousSidebarOpenRef.current && sidebarOpen === false) {
      openSidebarButtonRef.current?.focus();
    }
    previousSidebarOpenRef.current = sidebarOpen;
  }, [sidebarOpen]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A focus request switches to the source view once its content exists.
    if (requestedFocusLine !== undefined && source !== undefined) setMode('source');
  }, [requestedFocusLine, source]);

  useEffect(() => {
    if (!hasModes) return;
    try {
      window.sessionStorage.setItem(
        viewerSessionStorageKey('file-view-mode', fileName ?? 'source.txt'),
        mode,
      );
    } catch {
      // View state remains usable when browser storage is unavailable.
    }
  }, [fileName, hasModes, mode]);

  if (!hasContent && header === undefined && !showSidebarToggle && !hasArtifactToolbar) return null;
  if (header === undefined && !hasModes && !showSidebarToggle && !hasArtifactToolbar) {
    if (!hasPreview)
      return (
        <SourceView
          {...(annotations === undefined ? {} : { annotations })}
          fileName={fileName}
          focusLine={requestedFocusLine}
          focusRequestId={requestedFocusRequestId}
          review={review}
          source={source ?? ''}
        />
      );
    return htmlPreview?.(htmlPreviewTheme) ?? preview;
  }

  const activeMode = mode === 'source' ? 'source' : 'preview';
  // The toolbar is its own labelled region rather than a <header>: outside the viewer's <main> a
  // <header> would claim a second banner landmark beside the viewer rail, and a bare <div> would
  // leave the toolbar controls outside every landmark.
  return (
    <div className={`file-view${hasArtifactToolbar ? ' file-view-artifact' : ''}`}>
      <ViewerToolbarContent slot="file">
        <section
          aria-label={`${fileName ?? 'File'} view controls`}
          className={`file-view-toolbar${hasArtifactToolbar ? ' file-view-toolbar-artifact' : ''}`}
        >
          {header === undefined && !showSidebarToggle && !hasArtifactToolbar ? null : (
            <div className="file-view-meta">
              {showSidebarToggle && viewerControls === undefined ? (
                <button
                  aria-controls={sidebarControlsId}
                  aria-expanded={sidebarOpen}
                  aria-label={sidebarToggleLabel}
                  className="file-view-sidebar-toggle review-sidebar-tool"
                  onClick={onOpenSidebar}
                  ref={openSidebarButtonRef}
                  title={sidebarToggleLabel}
                  type="button"
                >
                  <SidebarSimpleIcon aria-hidden="true" size={18} weight="regular" />
                </button>
              ) : null}
              {hasArtifactToolbar ? (
                <>
                  <strong title={fileName}>
                    {viewerControls === undefined ? formatFileDisplayName(fileName) : fileName}
                  </strong>
                  <span className="file-view-format">{toolbar.formatLabel}</span>
                </>
              ) : (
                header
              )}
            </div>
          )}
          <ViewerToolbarContent slot="view">
            {hasModes ? (
              <Tabs
                activateOnFocus={false}
                className="file-view-tabs"
                onValueChange={(value) => setMode(value === 'source' ? 'source' : 'preview')}
                size="sm"
                tabs={[
                  { value: 'preview', label: 'Preview' },
                  { value: 'source', label: 'Source' },
                ]}
                value={activeMode}
                variant="segmented"
              />
            ) : null}
            {htmlPreview !== undefined && activeMode === 'preview' ? (
              <fieldset className="file-view-theme-tabs">
                <legend className={viewerControls ? 'viewer-control-label' : 'visually-hidden'}>
                  HTML preview theme
                </legend>
                <Tabs
                  activateOnFocus={false}
                  onValueChange={(value) =>
                    setHtmlPreviewTheme(value === 'light' ? 'light' : 'dark')
                  }
                  size="sm"
                  tabs={[
                    { value: 'dark', label: 'Dark' },
                    { value: 'light', label: 'Light' },
                  ]}
                  value={htmlPreviewTheme}
                  variant="segmented"
                />
              </fieldset>
            ) : null}
          </ViewerToolbarContent>
          <ViewerToolbarContent slot="download">
            {hasArtifactToolbar && toolbar.download !== undefined ? (
              <div className="file-view-actions">{toolbar.download}</div>
            ) : null}
          </ViewerToolbarContent>
        </section>
      </ViewerToolbarContent>
      {hasContent ? (
        <div className={`file-view-content${contentClassName ? ` ${contentClassName}` : ''}`}>
          {hasModes ? (
            activeMode === 'source' ? (
              <SourceView
                {...(annotations === undefined ? {} : { annotations })}
                download={toolbar?.download}
                fileName={fileName}
                focusLine={requestedFocusLine}
                focusRequestId={requestedFocusRequestId}
                review={review}
                source={source ?? ''}
              />
            ) : (
              (htmlPreview?.(htmlPreviewTheme) ?? preview)
            )
          ) : (
            (htmlPreview?.(htmlPreviewTheme) ??
            preview ?? (
              <SourceView
                {...(annotations === undefined ? {} : { annotations })}
                download={toolbar?.download}
                fileName={fileName}
                focusLine={requestedFocusLine}
                focusRequestId={requestedFocusRequestId}
                review={review}
                source={source ?? ''}
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
