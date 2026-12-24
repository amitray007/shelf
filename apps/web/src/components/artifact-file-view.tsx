import { Button } from '@cloudflare/kumo/components/button';
import { DownloadSimpleIcon } from '@phosphor-icons/react/DownloadSimple';
import { type ReactNode, useEffect, useMemo } from 'react';

import {
  type PassiveRenderer,
  prefersSourceView,
  requiresClientBytes,
  selectRenderer,
  supportsSourceView,
} from '../rendering.js';
import { DownloadOnlyState } from './download-only-state.js';
import {
  CodeView,
  decodeFileSource,
  FileLoadingState,
  type FileReviewProps,
  FileView,
} from './file-view.js';
import { formatFileType } from './format.js';
import {
  AudioPreview,
  DelimitedTablePreview,
  DocxPreview,
  ImagePreview,
  PdfPreview,
  StructuredDataPreview,
  VideoPreview,
  WorkbookPreview,
} from './lazy-file-previews.js';
import {
  LazyMarkdownProperties as MarkdownProperties,
  LazyMarkdownView as MarkdownView,
} from './lazy-views.js';
import type { HtmlPreviewTheme } from './renderer-frame.js';
import { SourceExcerptNotice, sourceExcerpt } from './source-excerpt.js';
import { useViewerControls, ViewerToolbarContent } from './viewer-controls.js';

type HtmlRenderer = Extract<PassiveRenderer, { kind: 'html' }>;

export interface ArtifactFileDescriptor {
  readonly id: string;
  readonly name: string;
  readonly mediaType: string;
}

export type ArtifactFileContent =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly bytes?: ArrayBuffer | undefined;
      readonly previewUrl?: string | undefined;
    };

export interface ArtifactFileCapabilities {
  readonly download?: (() => void) | undefined;
  readonly isolatedHtml?:
    | {
        readonly origin: string;
        readonly render: (renderer: HtmlRenderer, theme: HtmlPreviewTheme) => ReactNode;
      }
    | undefined;
}

export interface ArtifactFileSidebar {
  readonly controlsId?: string | undefined;
  readonly label: string;
  readonly onToggle: () => void;
  readonly open: boolean;
}

export interface ArtifactFileViewProps {
  readonly capabilities?: ArtifactFileCapabilities | undefined;
  readonly content: ArtifactFileContent;
  readonly file: ArtifactFileDescriptor;
  readonly review?: FileReviewProps | undefined;
  readonly sidebar?: ArtifactFileSidebar | undefined;
}

function FileImage({
  alt,
  bytes,
  mediaType,
  previewUrl,
}: {
  readonly alt: string;
  readonly bytes?: ArrayBuffer | undefined;
  readonly mediaType: string;
  readonly previewUrl?: string | undefined;
}) {
  const source = useMemo(
    () =>
      previewUrl === undefined && bytes !== undefined
        ? URL.createObjectURL(new Blob([bytes], { type: mediaType }))
        : previewUrl,
    [bytes, mediaType, previewUrl],
  );
  useEffect(
    () => () => {
      if (previewUrl === undefined && source?.startsWith('blob:')) URL.revokeObjectURL(source);
    },
    [previewUrl, source],
  );
  return source === undefined ? null : <ImagePreview alt={alt} key={source} src={source} />;
}

function FailedPreview() {
  return <p className="folder-preview-state">This file could not be loaded.</p>;
}

export function ArtifactFileView({
  capabilities,
  content,
  file,
  review,
  sidebar,
}: ArtifactFileViewProps) {
  const controls = useViewerControls();
  const renderer = selectRenderer(file.mediaType, capabilities?.isolatedHtml?.origin, file.name);
  const bytes = content.status === 'ready' ? content.bytes : undefined;
  const previewUrl = content.status === 'ready' ? content.previewUrl : undefined;
  const sourceEligible =
    bytes !== undefined &&
    renderer.kind !== 'docx' &&
    renderer.kind !== 'workbook' &&
    (requiresClientBytes(renderer) || supportsSourceView(file.mediaType, file.name));
  const source = useMemo(
    () => (sourceEligible && bytes !== undefined ? decodeFileSource(bytes) : null),
    [bytes, sourceEligible],
  );

  const download = capabilities?.download;
  const toolbar = {
    download:
      download === undefined ? undefined : (
        <Button
          aria-label="Download"
          icon={DownloadSimpleIcon}
          onClick={download}
          size="sm"
          title={`Download ${file.name}`}
          type="button"
          variant={controls ? 'secondary' : 'primary'}
        >
          <span className="file-view-download-label">Download</span>
        </Button>
      ),
    formatLabel: formatFileType(file.name, file.mediaType),
  };

  const markdown = useMemo(
    () => (renderer.kind === 'markdown' && source !== null ? sourceExcerpt(source) : null),
    [renderer.kind, source],
  );

  let preview: ReactNode | undefined;
  let htmlPreview: ((theme: HtmlPreviewTheme) => ReactNode) | undefined;
  if (content.status === 'loading') {
    preview = <FileLoadingState />;
  } else if (content.status === 'failed') {
    preview = <FailedPreview />;
  } else if (renderer.kind === 'html' && capabilities?.isolatedHtml !== undefined) {
    htmlPreview = (theme) => capabilities.isolatedHtml?.render(renderer, theme);
  } else if (renderer.kind === 'image' && (previewUrl !== undefined || bytes !== undefined)) {
    preview = (
      <FileImage alt={file.name} bytes={bytes} mediaType={file.mediaType} previewUrl={previewUrl} />
    );
  } else if (markdown !== null) {
    preview = (
      <section
        aria-label="Artifact document preview"
        className="artifact-surface artifact-document"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to focus and scroll this preview region.
        tabIndex={0}
      >
        <SourceExcerptNotice download={toolbar.download} excerpt={markdown} />
        <MarkdownView source={markdown.text} />
      </section>
    );
  } else if (renderer.kind === 'json' && source !== null) {
    preview = (
      <StructuredDataPreview
        fileName={file.name}
        mediaType={file.mediaType}
        showFileIdentity={false}
        showModeTabs={false}
        source={source}
      />
    );
  } else if (renderer.kind === 'table' && source !== null) {
    preview = (
      <DelimitedTablePreview
        fileName={file.name}
        mediaType={file.mediaType}
        showFileIdentity={false}
        showModeTabs={false}
        source={source}
      />
    );
  } else if (renderer.kind === 'docx' && bytes !== undefined) {
    preview = (
      <DocxPreview
        metadata={{ byteCount: bytes.byteLength, fileName: file.name, mediaType: file.mediaType }}
        src={bytes}
        title={file.name}
      />
    );
  } else if (renderer.kind === 'workbook' && bytes !== undefined) {
    preview = (
      <WorkbookPreview
        metadata={{
          byteCount: bytes.byteLength,
          fileName: file.name,
          format: 'xlsx',
          mediaType: file.mediaType,
        }}
        showFileIdentity={false}
        src={bytes}
        title={file.name}
      />
    );
  } else if (renderer.kind === 'text' && source !== null) {
    preview = (
      <CodeView
        download={toolbar.download}
        fileName={file.name}
        label="Artifact source preview"
        source={source}
      />
    );
  } else if (renderer.kind === 'pdf' && previewUrl !== undefined) {
    preview = (
      <div className="artifact-surface artifact-pdf">
        <PdfPreview src={previewUrl} />
      </div>
    );
  } else if (renderer.kind === 'audio' && previewUrl !== undefined) {
    preview = (
      <div className="artifact-surface artifact-media">
        <AudioPreview showFileIdentity={false} src={previewUrl} title={file.name} />
      </div>
    );
  } else if (renderer.kind === 'video' && previewUrl !== undefined) {
    preview = (
      <div className="artifact-surface artifact-media">
        <VideoPreview src={previewUrl} title={file.name} />
      </div>
    );
  } else if (source === null) {
    preview = (
      <div className="artifact-surface artifact-download">
        <DownloadOnlyState fileName={file.name} mediaType={file.mediaType} />
      </div>
    );
  }

  return (
    <>
      {controls ? (
        <>
          <ViewerToolbarContent slot="technical">
            <dl className="viewer-metadata-list">
              <div>
                <dt>Name</dt>
                <dd>{file.name}</dd>
              </div>
              <div>
                <dt>Media type</dt>
                <dd>{file.mediaType}</dd>
              </div>
            </dl>
          </ViewerToolbarContent>
          {renderer.kind === 'markdown' && source !== null ? (
            <MarkdownProperties source={source} />
          ) : null}
        </>
      ) : null}
      <FileView
        defaultMode={prefersSourceView(file.mediaType, file.name) ? 'source' : 'preview'}
        fileName={file.name}
        {...(htmlPreview === undefined ? {} : { htmlPreview })}
        key={file.id}
        preview={preview}
        review={review}
        {...(sidebar === undefined
          ? {}
          : {
              onOpenSidebar: sidebar.onToggle,
              sidebarControlsId: sidebar.controlsId,
              sidebarLabel: sidebar.label,
              sidebarOpen: sidebar.open,
            })}
        {...(source === null ? {} : { source })}
        toolbar={toolbar}
      />
    </>
  );
}
