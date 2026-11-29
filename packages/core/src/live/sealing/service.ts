import { createHash } from 'node:crypto';

import { FOLDER_LIMITS, LIVE_LIMITS, type LiveType } from '@shelf/contracts';

import { ShelfCoreError } from '../../errors.js';
import {
  canonicalFolderManifest,
  normalizePortableFolderPath,
  type StoredFolderFileEntry,
} from '../../folders/snapshot.js';
import type { ContentReader, ContentStore, SealedContent } from '../../publishing/ports.js';
import { createOpaqueId } from '../../publishing/publish.js';
import type { LiveGroup, LiveRepositories } from '../model.js';
import type { LiveSnapshot, LiveSnapshotSource, StoredLiveSnapshot } from './ports.js';

export const LIVE_SNAPSHOT_VERSION = 'shelf-live-snapshot/v1';
export const LIVE_SNAPSHOT_MEDIA_TYPE = 'application/vnd.shelf.live-snapshot+json';

export interface LiveSealer {
  seal(repositories: LiveRepositories, group: LiveGroup, at: Date): Promise<string | null>;
}

export interface LiveInitialSeal {
  sealInitial(input: {
    artifactId: string;
    workspaceId: string;
    liveType: LiveType;
    actorId: string;
    title: string;
    description: string;
  }): Promise<{ revisionId: string }>;
}

export interface LiveSealerDependencies {
  source: LiveSnapshotSource;
  contentStore: ContentStore;
  contentReader: ContentReader;
  generateRevisionId?: () => string;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .map(([key, item]) => [key, sortedJson(item)]),
  );
}

async function* chunks(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

async function sealObject(
  store: ContentStore,
  bytes: AsyncIterable<Uint8Array>,
  descriptor: Omit<SealedContent, 'contentId'>,
): Promise<SealedContent> {
  const staged = await store.stage(bytes, {});
  try {
    return await store.seal(staged, descriptor);
  } catch (error) {
    await store.discard(staged).catch(() => undefined);
    throw error;
  }
}

interface SnapshotFile {
  path: string;
  kind: 'file';
  mediaType: string;
  content: SealedContent;
  write?: () => Promise<SealedContent>;
}

function jsonFile(
  store: ContentStore,
  path: string,
  bytes: Uint8Array,
  mediaType = 'application/json',
): SnapshotFile {
  const descriptor = { contentHash: digest(bytes), byteCount: bytes.byteLength };
  return {
    kind: 'file',
    path,
    mediaType,
    content: { contentId: '', ...descriptor },
    write: () => sealObject(store, chunks(bytes), descriptor),
  };
}

async function snapshotSlot(
  dependencies: LiveSealerDependencies,
  repositories: LiveRepositories,
  artifactId: string,
  reference: { slotName: string; version: number },
): Promise<SnapshotFile> {
  const version = await repositories.readSlotVersion({ artifactId, ...reference });
  if (version === undefined) throw unavailable('A referenced live slot version is unavailable.');
  // Slot names are case-sensitive, while snapshot paths must be portable across filesystems.
  const { slotName } = reference;
  const safeName =
    /^[a-z0-9][a-z0-9_-]*$/u.test(slotName) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(slotName)
      ? slotName
      : `~${digest(encode(slotName)).slice('sha256:'.length)}`;
  const path = normalizePortableFolderPath(`slots/${safeName}.json`);
  const { payload } = version;
  if ('inlineRows' in payload) {
    return jsonFile(dependencies.contentStore, path, encode(sortedJson(payload.inlineRows)));
  }
  return {
    kind: 'file',
    path,
    mediaType: 'application/json',
    content: payload,
    async write() {
      return sealObject(
        dependencies.contentStore,
        await dependencies.contentReader.read(payload, {}),
        {
          contentHash: payload.contentHash,
          byteCount: payload.byteCount,
        },
      );
    },
  };
}

function unavailable(message: string): ShelfCoreError {
  return new ShelfCoreError('CONTENT_UNAVAILABLE', message, { retryable: true });
}

async function snapshotAsset(repositories: LiveRepositories, artifactId: string, path: string) {
  const file = await repositories.readLiveAsset(artifactId, path);
  if (file === undefined) throw unavailable('A referenced board asset is unavailable.');
  return file;
}

function checkPaths(files: readonly SnapshotFile[]): void {
  const paths = new Set<string>();
  for (const { path } of files) {
    const key = normalizePortableFolderPath(path).toLowerCase();
    if (paths.has(key)) throw unavailable('Live snapshot paths collide.');
    paths.add(key);
  }
  for (const key of paths) {
    const segments = key.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      if (paths.has(segments.slice(0, length).join('/'))) {
        throw unavailable('A live snapshot file cannot contain other files.');
      }
    }
  }
}

async function writeFile({
  path,
  kind,
  mediaType,
  content,
  write,
}: SnapshotFile): Promise<StoredFolderFileEntry> {
  return { path, kind, mediaType, content: write === undefined ? content : await write() };
}

async function writeSnapshot(
  dependencies: LiveSealerDependencies,
  repositories: LiveRepositories,
  artifactId: string,
  snapshot: LiveSnapshot,
  previousHash?: string,
): Promise<StoredLiveSnapshot | undefined> {
  const { contentStore, generateRevisionId = () => createOpaqueId('rev') } = dependencies;
  if (
    snapshot.state.byteLength > LIVE_LIMITS.stateBytes ||
    snapshot.assets.length + snapshot.slots.length + 3 > FOLDER_LIMITS.maxFiles
  ) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The live snapshot exceeds its limits.', {
      retryable: false,
    });
  }
  const slots = snapshot.slots.toSorted((a, b) =>
    a.slotName < b.slotName ? -1 : Number(a.slotName > b.slotName),
  );
  const files = [
    jsonFile(contentStore, 'content.json', snapshot.content),
    ...(await Promise.all(
      slots.map((slot) => snapshotSlot(dependencies, repositories, artifactId, slot)),
    )),
    ...(await Promise.all(
      snapshot.assets.map((path) => snapshotAsset(repositories, artifactId, path)),
    )),
  ];
  checkPaths(files);
  const { contentHash } = canonicalFolderManifest(files);
  if (contentHash === previousHash) return undefined;
  const entries: StoredFolderFileEntry[] = [];
  for (const file of files) entries.push(await writeFile(file));
  const slotEntries = entries.slice(1, 1 + slots.length);
  entries.push(
    await writeFile(
      jsonFile(contentStore, 'state.bin', snapshot.state, 'application/octet-stream'),
    ),
    await writeFile(
      jsonFile(
        contentStore,
        'slots.json',
        encode(
          slots.map((slot, index) => ({
            ...slot,
            path: slotEntries[index]?.path,
            content: slotEntries[index]?.content,
          })),
        ),
      ),
    ),
  );
  entries.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const manifest = (
    await writeFile(
      jsonFile(
        contentStore,
        'manifest.json',
        encode({ version: LIVE_SNAPSHOT_VERSION, entries }),
        LIVE_SNAPSHOT_MEDIA_TYPE,
      ),
    )
  ).content;
  return { artifactId, revisionId: generateRevisionId(), contentHash, manifest, entries };
}

export function createLiveInitialSeal(
  repositories: LiveRepositories,
  dependencies: LiveSealerDependencies,
): LiveInitialSeal {
  return {
    async sealInitial({ artifactId, workspaceId, liveType, actorId, title, description }) {
      const settings = await repositories.getSettings(artifactId);
      const committed = await repositories.readState(artifactId);
      if (
        settings?.liveType !== liveType ||
        committed?.state.committedSequence !== 0 ||
        settings.epoch !== committed.state.epoch ||
        (await repositories.latestSnapshotHash(artifactId)) !== undefined
      ) {
        throw new ShelfCoreError(
          'LIVE_EDIT_CONFLICT',
          'The live artifact is no longer at its initial state.',
          { retryable: false },
        );
      }
      const snapshot = await dependencies.source.snapshot({
        settings,
        state: committed.state,
        tail: [],
        sequence: 0,
      });
      const sealed = await writeSnapshot(dependencies, repositories, artifactId, snapshot);
      if (sealed === undefined) throw new Error('The initial live snapshot was skipped.');
      await repositories.insertLiveSnapshot({
        ...sealed,
        workspaceId,
        actorId,
        title,
        description,
        contributors: [actorId],
      });
      return { revisionId: sealed.revisionId };
    },
  };
}

export function createLiveSealer(dependencies: LiveSealerDependencies): LiveSealer {
  const { source } = dependencies;
  return {
    async seal(repositories, group, at) {
      const close = (revisionId: string | null) =>
        repositories.sealGroup({
          ...group,
          sealedAt: new Date(Math.max(at.getTime(), group.lastEditAt.getTime())),
          revisionId,
        });
      const { artifactId, epoch, throughSequence = 0 } = group;
      const steps = await repositories.listSteps(group.groupId);
      const firstStep = steps[0];
      if (firstStep === undefined && throughSequence === 0) {
        await close(null);
        return null;
      }
      const settings = await repositories.getSettings(artifactId);
      const committed = await repositories.readState(artifactId);
      if (
        firstStep === undefined ||
        settings?.epoch !== epoch ||
        committed?.state.epoch !== epoch ||
        throughSequence < committed.state.compactedThroughSequence ||
        throughSequence > committed.state.committedSequence
      ) {
        throw unavailable('The live group cannot be reconstructed at its committed sequence.');
      }
      const snapshot = await source.snapshot({
        settings,
        state: committed.state,
        tail: committed.tail.filter(({ sequence }) => sequence <= throughSequence),
        sequence: throughSequence,
      });
      const sealed = await writeSnapshot(
        dependencies,
        repositories,
        artifactId,
        snapshot,
        await repositories.latestSnapshotHash(artifactId),
      );
      if (sealed !== undefined) {
        await repositories.insertLiveSnapshot({
          ...sealed,
          actorId: firstStep.actorId,
          contributors: [...new Set(steps.map(({ actorId }) => actorId))],
        });
      }
      const revisionId = sealed?.revisionId ?? null;
      await repositories.compact({ artifactId, epoch, state: snapshot.state, throughSequence });
      await close(revisionId);
      return revisionId;
    },
  };
}
