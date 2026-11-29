import type { FolderEntry } from '@shelf/contracts';
import type { LoaderFunctionArgs } from 'react-router';

import {
  loadViewerFileBytes,
  loadViewerFolderEntryBytes,
  loadViewerFolderPage,
  loadViewerSealedSheet,
  MAX_VIEWER_CACHED_BYTES,
  type PublicSharePayload,
  PublicShareUnavailableError,
  resolveViewerShare,
  type ViewerAuthority,
  viewerSharePreviewUrl,
} from './api.js';
import { shareReferenceFromViewerPath, type ViewerShareReference } from './capability.js';
import {
  isHtmlPreview,
  MAX_IMAGE_PREVIEW_BYTES,
  prefetchRendererModules,
  requiresClientBytes,
  selectRenderer,
  usesPreviewUrl,
} from './rendering.js';
import { consumeShareBoot, prepareShareOpen } from './share-boot.js';
import type { FileShareResolution, FolderShareResolution } from './share-types.js';
import { isFileShareResolution, isFolderShareResolution } from './share-types.js';
import { consumeViewerRecovery } from './viewer-retry.js';

// Mirrors the folder browser's landing choice. A miss only costs one small extra request.
const FOLDER_LANDING_FILES = ['index.html', 'index.htm', 'README.md', 'readme.md'];
const MAX_SPECULATIVE_FOLDER_FILE_BYTES = 1024 * 1024;

export function folderLandingFile(entries: readonly FolderEntry[]): string | undefined {
  for (const path of FOLDER_LANDING_FILES) {
    const entry = entries.find((item) => item.kind === 'file' && item.path === path);
    if (entry?.kind === 'file' && entry.byteCount <= MAX_SPECULATIVE_FOLDER_FILE_BYTES)
      return entry.path;
  }
  return undefined;
}

function preconnectRenderer(origin: string | undefined): void {
  if (origin === undefined || typeof document === 'undefined') return;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return;
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return;
  if (
    [...document.querySelectorAll<HTMLLinkElement>('link[rel="preconnect"]')].some(
      (link) => link.href === `${url.origin}/`,
    )
  )
    return;
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = url.origin;
  link.crossOrigin = 'anonymous';
  document.head.append(link);
}

export async function viewerLoader({
  params,
  request,
}: LoaderFunctionArgs): Promise<PublicSharePayload> {
  const reference = shareReferenceFromViewerPath(`/s/${params.shareRef ?? ''}`);
  if (reference === null) throw new PublicShareUnavailableError({ failure: 'terminal' });

  const url = new URL(request.url);
  const revisionId = url.searchParams.get('revision') ?? undefined;
  const pending = consumeShareBoot(url, request.signal);
  const prepared =
    (pending === undefined ? undefined : await pending) ??
    (await prepareShareOpen(reference, request.signal, revisionId));
  const payload = await loadViewerPayload(
    reference,
    prepared.authority,
    request.signal,
    prepared.config,
    revisionId,
    prepared.resolution,
    url.searchParams.get('sealed') === '1',
  );
  // The route loaded, so an earlier exhausted request no longer needs a revalidation.
  consumeViewerRecovery();
  return payload;
}

export async function loadViewerPayload(
  reference: ViewerShareReference,
  authority: ViewerAuthority,
  signal: AbortSignal | undefined,
  rendererConfig:
    | string
    | undefined
    | Promise<{ readonly rendererOrigin?: string }>
    | (() => Promise<{ readonly rendererOrigin?: string }>),
  revisionId?: string,
  initialResolution?: FileShareResolution | FolderShareResolution,
  sealedLatest = false,
): Promise<PublicSharePayload> {
  const resolution =
    initialResolution ?? (await resolveViewerShare(reference, authority, signal, revisionId));
  if (isFolderShareResolution(resolution)) {
    const liveType = resolution.artifact.liveType;
    const sealed = sealedLatest || resolution.target.mode === 'pinned' || revisionId !== undefined;
    if (liveType !== undefined) {
      if (!sealed || liveType === 'data')
        return { kind: 'live', resolution, authority, liveType, sealed };
      const content: unknown =
        liveType === 'sheet'
          ? await loadViewerSealedSheet(resolution, authority, signal)
          : JSON.parse(
              new TextDecoder().decode(
                await loadViewerFolderEntryBytes(resolution, authority, 'content.json', signal),
              ),
            );
      const snapshot =
        liveType === 'board' && Array.isArray(content) ? { records: content } : content;
      if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
        throw new PublicShareUnavailableError();
      return {
        kind: 'live',
        resolution,
        authority,
        liveType,
        sealed,
        snapshot: snapshot as Record<string, unknown>,
      };
    }
    // Begin the first tree page while the viewer UI chunk and renderer config load.
    void loadViewerFolderPage(resolution, authority, signal)
      .then((page) => {
        // The folder browser opens its landing file once its 60 KiB chunk arrives. Fetch that
        // file now so the browser finds it in the content cache instead of starting then.
        const landing = folderLandingFile(page.items);
        if (landing !== undefined)
          // oxlint-disable-next-line promise/no-nesting -- The landing request is detached from the first-page promise so it does not extend its lifetime.
          void loadViewerFolderEntryBytes(resolution, authority, landing, signal).catch(
            () => undefined,
          );

        return undefined;
      })
      .catch(() => undefined);
    if (typeof window !== 'undefined') prefetchRendererModules({ kind: 'folder' });
    const config =
      typeof rendererConfig === 'string'
        ? { rendererOrigin: rendererConfig }
        : typeof rendererConfig === 'function'
          ? await rendererConfig()
          : await rendererConfig;
    const rendererOrigin = config?.rendererOrigin;
    preconnectRenderer(rendererOrigin);
    return {
      kind: 'folder',
      resolution,
      authority,
      ...(rendererOrigin === undefined ? {} : { rendererOrigin }),
    };
  }
  if (!isFileShareResolution(resolution)) throw new PublicShareUnavailableError();
  const config = isHtmlPreview(resolution.revision.mediaType, resolution.revision.originalFileName)
    ? typeof rendererConfig === 'string'
      ? { rendererOrigin: rendererConfig }
      : typeof rendererConfig === 'function'
        ? await rendererConfig()
        : await rendererConfig
    : undefined;
  const rendererOrigin = config?.rendererOrigin;
  preconnectRenderer(rendererOrigin);
  if (typeof window !== 'undefined') {
    prefetchRendererModules({
      kind: 'file',
      mediaType: resolution.revision.mediaType,
      originalFileName: resolution.revision.originalFileName,
    });
  }
  const renderer = selectRenderer(
    resolution.revision.mediaType,
    rendererOrigin,
    resolution.revision.originalFileName,
  );
  const needsBytes =
    requiresClientBytes(renderer) ||
    (renderer.kind === 'image' && resolution.revision.byteCount <= MAX_IMAGE_PREVIEW_BYTES);
  if (needsBytes && resolution.revision.byteCount <= MAX_VIEWER_CACHED_BYTES) {
    // The file view joins this request through ContentCache. A speculative failure retries there.
    void loadViewerFileBytes(resolution, authority, signal).catch(() => undefined);
  }
  const previewUrl =
    !needsBytes && usesPreviewUrl(renderer)
      ? viewerSharePreviewUrl(resolution, authority)
      : undefined;
  return {
    kind: 'file',
    resolution,
    authority,
    needsBytes,
    ...(previewUrl === undefined ? {} : { previewUrl }),
    ...(rendererOrigin === undefined ? {} : { rendererOrigin }),
  };
}
