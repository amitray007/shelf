import {
  assertLiveSnapshotLimits,
  ShelfCoreError,
  type LiveEpoch,
  type LiveMemberAuthority,
  type LivePreparedImport,
  type LiveRepositories,
  type StoredFolderFileEntry,
} from '@shelf/core';
import { liveAssetUrl, liveImageAssets, liveImageNodes } from '@shelf/core/live/doc';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

import type { ShelfAppDependencies } from '../../app.js';
import { imageAssetName, storeLiveAssetBytes } from '../asset-bytes.js';
import {
  isShelfRevisionImage,
  loadExportImage,
  resolveShelfExportImage,
} from '../export-images.js';
import { projectRichText } from './rich-text.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

function imageSources(content: JSONContent): Set<string> {
  const sources = new Set<string>();
  for (const { attrs } of liveImageNodes(content))
    if (typeof attrs?.src === 'string') sources.add(attrs.src);
  return sources;
}

export function projectOwnedImages(document: Y.Doc, content: JSONContent, artifactId: string) {
  const names = liveImageAssets(document);
  const assets = new Set<string>();
  for (const { attrs } of liveImageNodes(content)) {
    const name = typeof attrs?.src === 'string' ? names.get(attrs.src) : undefined;
    if (name === undefined || attrs === undefined) continue;
    attrs.src = liveAssetUrl(artifactId, name);
    assets.add(`assets/${name}`);
  }
  return [...assets].sort();
}

export async function richTextReferencesAsset(
  repository: Pick<LiveRepositories, 'readState'>,
  { artifactId, epoch }: LiveEpoch,
  kind: 'doc' | 'slides',
  path: string,
) {
  const committed = await repository.readState(artifactId);
  if (committed?.state.epoch !== epoch) return false;
  const doc = new Y.Doc();
  try {
    replayYjsState(doc, committed);
    return projectOwnedImages(doc, projectRichText(doc, kind), artifactId).includes(path);
  } finally {
    doc.destroy();
  }
}

export function assertImageBindingsUnchanged(before: Y.Doc, after: Y.Doc) {
  const previous = liveImageAssets(before);
  const current = liveImageAssets(after);
  if (
    previous.size !== current.size ||
    [...previous].some(([src, name]) => name !== current.get(src))
  )
    throw new ShelfCoreError('INVALID_REQUEST', 'Shelf manages live image assets.', {
      retryable: false,
    });
}

export function createRichTextImageCapture(options: {
  dependencies: Pick<
    ShelfAppDependencies,
    'authorizer' | 'revisionRepository' | 'contentReader' | 'contentStore'
  >;
  repositories: Pick<LiveRepositories, 'getSettings' | 'readLiveAsset'>;
  origin: string;
  maxTotalBytes: number;
  reportError(error: unknown): void;
}) {
  const { dependencies, repositories, origin, maxTotalBytes, reportError } = options;
  const store = dependencies.contentStore;
  return async (
    candidate: Y.Doc,
    content: JSONContent,
    introduced: ReadonlySet<string>,
    actor: Pick<LiveMemberAuthority, 'actorId' | 'installationId'>,
    signal: AbortSignal,
  ) => {
    const resolve = resolveShelfExportImage(dependencies, repositories, origin, actor, signal);
    const bindings = liveImageAssets(candidate);
    const files = new Map<string, StoredFolderFileEntry>();
    let remaining = MAX_CAPTURE_BYTES;

    async function discard(retained: ReadonlySet<string>) {
      for (const {
        content: { contentId },
      } of files.values()) {
        if (!retained.has(contentId)) await store.deleteSealed?.(contentId).catch(reportError);
      }
    }

    try {
      for (const src of introduced) {
        if (bindings.has(src) || !isShelfRevisionImage(src, origin)) continue;
        signal.throwIfAborted();
        const image = await loadExportImage(
          src,
          Math.min(remaining, MAX_IMAGE_BYTES),
          false,
          resolve,
        );
        if (image === undefined)
          throw new ShelfCoreError(
            'INVALID_REQUEST',
            'The Shelf image is unavailable or exceeds the image limit.',
            {
              retryable: false,
            },
          );
        remaining -= image.data.byteLength;
        const name = imageAssetName(image.data);
        if (!files.has(name)) {
          files.set(name, {
            kind: 'file',
            path: `assets/${name}`,
            mediaType: image.mediaType,
            content: await storeLiveAssetBytes(store, image.data, name, signal),
          });
        }
        bindings.set(src, name);
      }
      assertRichTextSnapshotLimits(candidate, content, Y.encodeStateAsUpdate(candidate).byteLength);
    } catch (error) {
      await discard(new Set());
      throw error;
    }

    return {
      async discardAfterFailure(
        repository: Pick<LiveRepositories, 'transaction'>,
        artifactId: string,
      ) {
        if (files.size === 0) return;
        // The artifact lock lets an in-flight commit finish before checking its outcome.
        const retained = await repository
          .transaction(artifactId, async (transaction) => {
            const ids = new Set<string>();
            for (const { path } of files.values()) {
              const entry = await transaction.readLiveAsset(artifactId, path);
              if (entry !== undefined) ids.add(entry.content.contentId);
            }
            return ids;
          })
          .catch((error: unknown) => {
            reportError(error);
            return undefined;
          });
        if (retained !== undefined) await discard(retained);
      },
      async register(transaction: Pick<LiveRepositories, 'registerLiveAsset'>, key: LiveEpoch) {
        const retained = new Set<string>();
        for (const { path, mediaType, content: file } of files.values()) {
          const stored = await transaction.registerLiveAsset({
            ...key,
            path,
            mediaType,
            content: file,
            maxTotalBytes,
          });
          retained.add(stored.contentId);
        }
        return retained;
      },
      discard,
    };
  };
}

export function assertRichTextSnapshotLimits(
  document: Y.Doc,
  content: JSONContent,
  stateBytes = 0,
) {
  const bindings = liveImageAssets(document);
  const assets = new Set([...imageSources(content)].flatMap((src) => bindings.get(src) ?? []));
  const slots = new Set(slideChartSlots(content.content ?? []));
  assertLiveSnapshotLimits(stateBytes, assets.size + slots.size);
}

export type RichTextImageCapture = ReturnType<typeof createRichTextImageCapture>;

export async function prepareImportedImages(
  state: Uint8Array,
  kind: 'doc' | 'slides',
  capture: RichTextImageCapture,
  actor: Pick<LiveMemberAuthority, 'actorId' | 'installationId'>,
  signal: AbortSignal,
): Promise<LivePreparedImport | undefined> {
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, state);
    const content = projectRichText(document, kind);
    const sources = imageSources(content);
    if (sources.size === 0) return undefined;
    const assets = await capture(document, content, sources, actor, signal);
    return { ...assets, state: Y.encodeStateAsUpdate(document) };
  } finally {
    document.destroy();
  }
}

export async function prepareImageUpdate(
  document: Y.Doc,
  update: Uint8Array,
  content: JSONContent,
  kind: 'doc' | 'slides',
  capture: RichTextImageCapture,
  actor: LiveMemberAuthority,
  signal: AbortSignal,
) {
  const known = liveImageAssets(document);
  const sources = [...imageSources(content)].filter((src) => !known.has(src));
  if (sources.length === 0) return undefined;
  const previous = imageSources(projectRichText(document, kind));
  const introduced = new Set(sources.filter((src) => !previous.has(src)));
  if (introduced.size === 0) return undefined;
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(document));
    Y.applyUpdate(candidate, update);
    // Keep the source text stable for agent conflict checks. Persist the owned ID beside it.
    const vector = Y.encodeStateVector(candidate);
    const assets = await capture(candidate, content, introduced, actor, signal);
    return {
      assets,
      update:
        liveImageAssets(candidate).size === known.size
          ? update
          : Y.mergeUpdates([update, Y.encodeStateAsUpdate(candidate, vector)]),
    };
  } finally {
    candidate.destroy();
  }
}
