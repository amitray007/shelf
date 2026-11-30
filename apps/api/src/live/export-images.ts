import { READ_REVISION_OPERATION } from '@shelf/contracts';
import {
  createFolderEntryContentService,
  createReadRevisionService,
  type LiveRepositories,
} from '@shelf/core';
import { liveImageNodes } from '@shelf/core/live/doc';
import type { JSONContent } from '@shelf/core/live/slides';
import { imageSize } from 'image-size';

import type { ShelfAppDependencies } from '../app.js';
import type { AuthenticationContext } from '../authenticate.js';

const imageFormats = new Map<string, ExportImage['type']>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
] as const);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_SOURCES = 32;
export const LIVE_EXPORT_IMAGE_BYTES = 16 * 1024 * 1024;

interface ExportImage {
  data: Buffer;
  mediaType: string;
  type: 'png' | 'jpg' | 'gif' | 'webp';
  width: number;
  height: number;
}

interface ImageContent {
  byteCount: number;
  mediaType: string;
  read(): Promise<AsyncIterable<Uint8Array>>;
}

export type ExportImages = ReadonlyMap<JSONContent, ExportImage>;
export type ResolveExportImage = (src: string) => Promise<ImageContent | undefined>;

export function safeExportLink(href: unknown): string | undefined {
  if (typeof href !== 'string') return undefined;
  const url = URL.parse(href);
  if (url && ['http:', 'https:', 'mailto:'].includes(url.protocol)) return url.href;
}

export function imageLabel({ attrs }: JSONContent): string {
  const { alt, src } = attrs ?? {};
  const label = typeof alt === 'string' ? alt : '';
  if (typeof src !== 'string' || /^data:/iu.test(src)) return label;
  return label ? `${label} (${src})` : src;
}

function sameOriginImage(src: string, origin: string | undefined) {
  if (origin === undefined) return undefined;
  const url = URL.parse(src, origin);
  return url?.origin === origin && !url.username && !url.password ? url : undefined;
}

function revisionImage(url: URL) {
  return /^\/api\/v1\/revisions\/(rev_[A-Za-z0-9_-]{22})\/(content|preview|tree\/content(?:\/preview)?)$/u.exec(
    url.pathname,
  );
}

function liveImage(url: URL) {
  return /^\/api\/v1\/live\/(art_[A-Za-z0-9_-]{22})\/assets\/([a-f0-9]{64})$/u.exec(url.pathname);
}

export function isShelfImage(src: string, origin: string) {
  const url = sameOriginImage(src, origin);
  return url !== undefined && (revisionImage(url) !== null || liveImage(url) !== null);
}

export function resolveShelfExportImage(
  dependencies: Pick<ShelfAppDependencies, 'authorizer' | 'revisionRepository' | 'contentReader'>,
  repositories: Pick<LiveRepositories, 'getSettings' | 'readLiveAsset'>,
  origin: string | undefined,
  actor: Pick<AuthenticationContext, 'actorId' | 'installationId'>,
  signal: AbortSignal,
): ResolveExportImage {
  const readRevision = createReadRevisionService(dependencies);
  const readEntry = createFolderEntryContentService({
    ...dependencies,
    folders: dependencies.revisionRepository,
  });
  const scope = { ...actor, signal };
  return async (src) => {
    const url = sameOriginImage(src, origin);
    if (url === undefined) return undefined;
    const revision = revisionImage(url);
    const revisionId = revision?.[1];
    if (revisionId !== undefined) {
      const path = url.searchParams.get('path');
      return revision?.[2]?.startsWith('tree/')
        ? path === null
          ? undefined
          : readEntry({ ...scope, revisionId, path })
        : readRevision({ ...scope, revisionId });
    }
    const asset = liveImage(url);
    const artifactId = asset?.[1];
    const name = asset?.[2];
    if (artifactId === undefined || name === undefined) return undefined;
    const artifact = await dependencies.revisionRepository.findArtifactIdentity(artifactId);
    if (artifact?.installationId !== actor.installationId) return undefined;
    await dependencies.authorizer.authorize(
      {
        ...actor,
        workspaceId: artifact.workspaceId,
        action: READ_REVISION_OPERATION,
      },
      signal,
    );
    if ((await repositories.getSettings(artifactId)) === undefined) return undefined;
    const file = await repositories.readLiveAsset(artifactId, `assets/${name}`);
    if (file === undefined) return undefined;
    return {
      byteCount: file.content.byteCount,
      mediaType: file.mediaType,
      read: () => dependencies.contentReader.read(file.content, { signal }),
    };
  };
}

function measuredImage(mediaType: string, data: Buffer, docx: boolean): ExportImage | undefined {
  const type = imageFormats.get(mediaType);
  if (type === undefined || (docx && type === 'webp')) return undefined;
  const size = imageSize(data);
  if (size.type === type && size.width && size.height)
    return { data, mediaType, type, width: size.width, height: size.height };
}

export async function loadExportImage(
  src: string,
  limit: number,
  docx: boolean,
  resolveImage: ResolveExportImage | undefined,
) {
  if (/^data:/iu.test(src)) {
    if (src.length > 4 * Math.ceil(limit / 3) + 32) return undefined;
    const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/]+={0,2})$/iu.exec(src);
    if (!data?.[1] || !data[2]) return undefined;
    const bytes = Buffer.from(data[2], 'base64');
    return bytes.length > limit ? undefined : measuredImage(data[1].toLowerCase(), bytes, docx);
  }
  const file = await resolveImage?.(src);
  if (file === undefined || file.byteCount < 1 || file.byteCount > limit) return undefined;
  const mediaType = file.mediaType.toLowerCase();
  if (!imageFormats.has(mediaType)) return undefined;
  const bytes = Buffer.alloc(file.byteCount);
  let offset = 0;
  for await (const chunk of await file.read()) {
    if (chunk.length > bytes.length - offset) return undefined;
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return offset === bytes.length ? measuredImage(mediaType, bytes, docx) : undefined;
}

export async function collectExportImages(
  document: JSONContent,
  options: { resolveImage?: ResolveExportImage; signal: AbortSignal; bytes: number; docx: boolean },
): Promise<ExportImages> {
  const images = new Map<JSONContent, ExportImage>();
  const sources = new Map<string, ExportImage | undefined>();
  const { signal } = options;
  let remaining = options.bytes;
  for (const node of liveImageNodes(document)) {
    if (remaining <= 0) break;
    signal.throwIfAborted();
    const src = node.attrs?.src;
    if (typeof src !== 'string') continue;
    if (!sources.has(src) && sources.size < MAX_IMAGE_SOURCES) {
      const image = await loadExportImage(
        src,
        Math.min(MAX_IMAGE_BYTES, remaining),
        options.docx,
        options.resolveImage,
      ).catch(() => {
        signal.throwIfAborted();
        return undefined;
      });
      sources.set(src, image);
    }
    const image = sources.get(src);
    if (image === undefined || image.data.length > remaining) continue;
    remaining -= image.data.length;
    images.set(node, image);
  }
  return images;
}
