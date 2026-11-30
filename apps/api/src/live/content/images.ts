import {
  assertLiveSnapshotLimits,
  ShelfCoreError,
  type LiveEpoch,
  type LiveMemberAuthority,
  type LivePreparedImport,
  type LiveRepositories,
  type StoredFolderFileEntry,
} from '@shelf/core';
import {
  liveAssetUrl,
  liveDocField,
  liveImageAssets,
  liveImageKey,
  liveImageNodes,
} from '@shelf/core/live/doc';
import { type JSONContent, liveSlidesField, slideChartSlots } from '@shelf/core/live/slides';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

import type { ShelfAppDependencies } from '../../app.js';
import { imageAssetName, storeLiveAssetBytes } from '../asset-bytes.js';
import { isShelfImage, loadExportImage, resolveShelfExportImage } from '../export-images.js';
import { projectRichText } from './rich-text.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

export function richTextImageSources(content: JSONContent): Map<string, string> {
  const sources = new Map<string, string>();
  for (const { attrs } of liveImageNodes(content))
    if (typeof attrs?.src === 'string' && !sources.has(attrs.src))
      sources.set(attrs.src, liveImageKey(attrs.src));
  return sources;
}

export function obsoleteImageBindings(document: Y.Doc, keys: ReadonlySet<string>): string[] {
  return [...liveImageAssets(document).keys()].filter((key) => !keys.has(key));
}

export function projectOwnedImages(document: Y.Doc, content: JSONContent, artifactId: string) {
  const names = liveImageAssets(document);
  const assets = new Set<string>();
  for (const { attrs } of liveImageNodes(content)) {
    const name = typeof attrs?.src === 'string' ? names.get(liveImageKey(attrs.src)) : undefined;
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
  // Include tombstones so a client cannot introduce a hidden map key by setting and deleting it.
  const previous = liveImageAssets(before)._map;
  const current = liveImageAssets(after)._map;
  if (
    previous.size !== current.size ||
    [...current].some(([key, item]) => {
      const prior = previous.get(key);
      return (
        prior?.id.client !== item.id.client ||
        prior.id.clock !== item.id.clock ||
        prior.deleted !== item.deleted
      );
    })
  )
    throw new ShelfCoreError('INVALID_REQUEST', 'Shelf manages live image assets.', {
      retryable: false,
    });
}

function clearUnavailableImages(
  document: Y.Doc,
  kind: 'doc' | 'slides',
  unavailable: ReadonlySet<string>,
): void {
  const fragment = document.getXmlFragment(kind === 'doc' ? liveDocField : liveSlidesField);
  for (const node of fragment.createTreeWalker(
    (child) => child instanceof Y.XmlElement && child.nodeName === 'image',
  )) {
    if (!(node instanceof Y.XmlElement)) continue;
    const src = node.getAttribute('src');
    if (src !== undefined && unavailable.has(src)) node.removeAttribute('src');
  }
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
    introduced: ReadonlyMap<string, string>,
    actor: Pick<LiveMemberAuthority, 'actorId' | 'installationId'>,
    signal: AbortSignal,
    placeholderKind?: 'doc' | 'slides',
  ) => {
    const resolve = resolveShelfExportImage(dependencies, repositories, origin, actor, signal);
    const bindings = liveImageAssets(candidate);
    const files = new Map<string, StoredFolderFileEntry>();
    const unavailable = new Set<string>();
    let remaining = MAX_CAPTURE_BYTES;

    async function discard(retained: ReadonlySet<string>) {
      for (const {
        content: { contentId },
      } of files.values()) {
        if (!retained.has(contentId)) await store.deleteSealed?.(contentId).catch(reportError);
      }
    }

    try {
      for (const [src, key] of introduced) {
        if (!isShelfImage(src, origin)) continue;
        signal.throwIfAborted();
        const image = await loadExportImage(
          src,
          Math.min(remaining, MAX_IMAGE_BYTES),
          false,
          resolve,
        ).catch(() => {
          signal.throwIfAborted();
          return undefined;
        });
        if (image === undefined) {
          if (placeholderKind !== undefined) {
            unavailable.add(src);
            continue;
          }
          throw new ShelfCoreError(
            'INVALID_REQUEST',
            'The Shelf image is unavailable or exceeds the image limit.',
            {
              retryable: false,
            },
          );
        }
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
        bindings.set(key, name);
      }
      if (placeholderKind !== undefined && unavailable.size > 0)
        clearUnavailableImages(candidate, placeholderKind, unavailable);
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
  sources: ReadonlyMap<string, string>,
  stateBytes = 0,
) {
  const bindings = liveImageAssets(document);
  const assets = new Set([...sources.values()].flatMap((key) => bindings.get(key) ?? []));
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
    const sources = richTextImageSources(content);
    const assets = await capture(document, sources, actor, signal);
    const prepared = Y.encodeStateAsUpdate(document);
    try {
      assertRichTextSnapshotLimits(document, content, sources, prepared.byteLength);
      return { ...assets, state: prepared };
    } catch (error) {
      await assets.discard(new Set());
      throw error;
    }
  } finally {
    document.destroy();
  }
}

export async function prepareImageUpdate(
  document: Y.Doc,
  update: Uint8Array,
  sources: ReadonlyMap<string, string>,
  previousSources: () => ReadonlyMap<string, string>,
  capture?: (
    candidate: Y.Doc,
    introduced: ReadonlyMap<string, string>,
  ) => ReturnType<RichTextImageCapture>,
) {
  const known = liveImageAssets(document);
  const keys = new Set(sources.values());
  const obsolete = obsoleteImageBindings(document, keys);
  const introduced = [...sources].filter(([src]) => !previousSources().has(src));
  const reintroduced = introduced.filter(([, key]) => known.has(key));
  const uncaptured = new Map(introduced.filter(([, key]) => !known.has(key)));
  if (
    obsolete.length === 0 &&
    reintroduced.length === 0 &&
    (capture === undefined || uncaptured.size === 0)
  )
    return undefined;
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(document));
    Y.applyUpdate(candidate, update);
    const changes: Uint8Array[] = [];
    candidate.on('update', (bytes) => changes.push(bytes));
    const bindings = liveImageAssets(candidate);
    candidate.transact(() => {
      for (const key of obsolete) bindings.delete(key);
      // A seal can prune a legacy binding from persisted state while this room stays open.
      for (const [, key] of reintroduced) {
        const name = known.get(key);
        if (name !== undefined) bindings.set(key, name);
      }
    });
    const assets = uncaptured.size === 0 ? undefined : await capture?.(candidate, uncaptured);
    return {
      assets,
      update: changes.length === 0 ? update : Y.mergeUpdates([update, ...changes]),
    };
  } finally {
    candidate.destroy();
  }
}
