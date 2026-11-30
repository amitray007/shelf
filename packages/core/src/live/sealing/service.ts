import { createHash } from 'node:crypto';

import {
  LIVE_LIMITS,
  LIVE_SNAPSHOT_FILES,
  LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT,
} from '@shelf/contracts';

import { ShelfCoreError } from '../../errors.js';
import { sealFolderManifest } from '../../folders/publish.js';
import {
  canonicalFolderManifest,
  normalizePortableFolderPath,
  type StoredFolderEntry,
  type StoredFolderDirectoryEntry,
  type StoredFolderFileEntry,
} from '../../folders/snapshot.js';
import type { ContentReader, ContentStore, SealedContent } from '../../publishing/ports.js';
import { createOpaqueId } from '../../publishing/publish.js';
import type { LiveInitialSeal } from '../access/initial-seal.js';
import type { LiveGroup, LiveRepositories } from '../model.js';
import type { LiveSnapshot, LiveSnapshotSource, StoredLiveSnapshot } from './ports.js';

export {
  FOLDER_MANIFEST_VERSION as LIVE_SNAPSHOT_VERSION,
  LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT,
} from '@shelf/contracts';
// Live revisions keep the media type required by existing database constraints.
export const LIVE_SNAPSHOT_MEDIA_TYPE = 'application/vnd.shelf.live-snapshot+json';

export interface LiveSealer {
  /** Record the boundary and its slot versions inside the same artifact transaction. */
  freeze(repositories: LiveRepositories, group: LiveGroup): Promise<LiveGroup>;
  seal(
    repositories: LiveRepositories,
    group: LiveGroup,
    at: Date,
    options?: { background?: boolean; written?: string[]; signal?: AbortSignal },
  ): Promise<string | null>;
  discardWritten(contentIds: readonly string[]): Promise<void>;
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
  return Buffer.from(JSON.stringify(value));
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
  createdAt?: string;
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
    const bytes = encode(sortedJson(payload.inlineRows));
    const descriptor = { contentHash: digest(bytes), byteCount: bytes.byteLength };
    return {
      kind: 'file',
      path,
      mediaType: 'application/json',
      content: { contentId: '', ...descriptor },
      createdAt: version.createdAt.toISOString(),
      async write() {
        // Keep descriptors across the hash check, then materialize one inline payload at a time.
        const current = await repositories.readSlotVersion({ artifactId, ...reference });
        if (current === undefined || !('inlineRows' in current.payload))
          throw unavailable('A referenced live slot version is unavailable.');
        return sealObject(
          dependencies.contentStore,
          chunks(encode(sortedJson(current.payload.inlineRows))),
          descriptor,
        );
      },
    };
  }
  // The retained writer captures this descriptor without retaining the inline payload.
  const stored = payload;
  return {
    kind: 'file',
    path,
    mediaType: 'application/json',
    content: stored,
    createdAt: version.createdAt.toISOString(),
    async write() {
      return sealObject(
        dependencies.contentStore,
        await dependencies.contentReader.read(stored, {}),
        {
          contentHash: stored.contentHash,
          byteCount: stored.byteCount,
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

function snapshotDirectories(files: readonly SnapshotFile[]): StoredFolderDirectoryEntry[] {
  const paths = new Set<string>();
  for (const { path } of files) {
    const key = normalizePortableFolderPath(path).toLowerCase();
    if (paths.has(key)) throw unavailable('Live snapshot paths collide.');
    paths.add(key);
  }
  const directories = new Map<string, StoredFolderDirectoryEntry>();
  for (const { path } of files) {
    const segments = path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const parent = segments.slice(0, length).join('/');
      const key = parent.toLowerCase();
      if (paths.has(key)) {
        throw unavailable('A live snapshot file cannot contain other files.');
      }
      const existing = directories.get(key);
      if (existing !== undefined && existing.path !== parent) {
        throw unavailable('Live snapshot directories collide.');
      }
      directories.set(key, { kind: 'directory', path: parent });
    }
  }
  return [...directories.values()];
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

export function assertLiveSnapshotLimits(stateBytes: number, payloadFiles: number): void {
  if (payloadFiles > LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT) {
    throw new ShelfCoreError(
      'LIVE_STATE_TOO_LARGE',
      `A live snapshot can contain at most ${LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT} payload files. Remove slot bindings or assets before sealing.`,
      { retryable: false },
    );
  }
  if (stateBytes > LIVE_LIMITS.stateBytes) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The live snapshot exceeds its limits.', {
      retryable: false,
    });
  }
}

async function writeSnapshot(
  dependencies: LiveSealerDependencies,
  repositories: LiveRepositories,
  artifactId: string,
  snapshot: LiveSnapshot,
  previous: readonly StoredFolderEntry[] = [],
  written?: string[],
): Promise<StoredLiveSnapshot | undefined> {
  const { contentStore, generateRevisionId = () => createOpaqueId('rev') } = dependencies;
  assertLiveSnapshotLimits(
    snapshot.state.byteLength,
    snapshot.assets.length + snapshot.slots.length,
  );
  const slots = snapshot.slots.toSorted((a, b) =>
    a.slotName < b.slotName ? -1 : Number(a.slotName > b.slotName),
  );
  const slotFiles: SnapshotFile[] = [];
  for (const slot of slots) {
    slotFiles.push(await snapshotSlot(dependencies, repositories, artifactId, slot));
  }
  const slotIndex = slotFiles.map(
    ({ path, createdAt, content: { contentHash, byteCount } }, index) => ({
      ...slots[index],
      createdAt,
      path,
      contentHash,
      byteCount,
    }),
  );
  const files = [
    jsonFile(contentStore, LIVE_SNAPSHOT_FILES.content, snapshot.content),
    jsonFile(contentStore, LIVE_SNAPSHOT_FILES.state, snapshot.state, 'application/octet-stream'),
    jsonFile(contentStore, LIVE_SNAPSHOT_FILES.slots, encode(slotIndex)),
    ...slotFiles,
  ];
  for (const path of snapshot.assets) {
    files.push(await snapshotAsset(repositories, artifactId, path));
  }
  const directories = snapshotDirectories(files);
  const visibleFiles = (entries: readonly StoredFolderEntry[]) =>
    entries.filter(({ path }) => path !== LIVE_SNAPSHOT_FILES.state);
  if (
    previous.length > 0 &&
    canonicalFolderManifest(visibleFiles([...directories, ...files])).contentHash ===
      canonicalFolderManifest(visibleFiles(previous)).contentHash
  )
    return undefined;
  const canonical = canonicalFolderManifest([...directories, ...files]);

  const entries: StoredFolderFileEntry[] = [];
  for (const file of files) {
    const entry = await writeFile(file);
    if (file.write !== undefined) written?.push(entry.content.contentId);
    entries.push(entry);
  }
  const manifest = await sealFolderManifest(contentStore, canonical);
  written?.push(manifest.contentId);
  return {
    artifactId,
    revisionId: generateRevisionId(),
    contentHash: canonical.contentHash,
    manifest,
    entries: [...directories, ...entries],
  };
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
        (await repositories.latestSnapshotEntries(artifactId)).length > 0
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
        slots: repositories,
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
  const { source, contentStore } = dependencies;
  async function discardWritten(contentIds: readonly string[]): Promise<void> {
    for (const id of contentIds) await contentStore.deleteSealed?.(id).catch(() => undefined);
  }
  return {
    discardWritten,
    async freeze(repositories, group) {
      const { artifactId, epoch, throughSequence = 0 } = group;
      const settings = await repositories.getSettings(artifactId);
      if (settings?.epoch !== epoch)
        throw unavailable('The live group epoch changed before freezing.');
      let slots = group.frozenSlots ?? [];
      if (settings.liveType !== 'board' && throughSequence > 0 && source.slotNames) {
        const committed = await repositories.readState(artifactId, throughSequence);
        if (
          committed === undefined ||
          throughSequence < committed.state.compactedThroughSequence ||
          throughSequence > committed.state.committedSequence
        )
          throw unavailable('The live group cannot be reconstructed at its committed sequence.');
        const names = source.slotNames({ ...committed, settings, sequence: throughSequence });
        slots = await repositories.readSlotReferences(artifactId, [...new Set(names)]);
      }
      return repositories.freezeGroup(group, slots);
    },
    async seal(repositories, group, at, options) {
      const { artifactId, epoch, throughSequence = 0 } = group;
      const signal = options?.signal;
      signal?.throwIfAborted();
      async function isCurrent(transaction: LiveRepositories): Promise<boolean> {
        const oldest = await transaction.getFrozenGroup(artifactId);
        return (
          oldest?.groupId === group.groupId && oldest.throughSequence === group.throughSequence
        );
      }
      const publish = async (commit: (transaction: LiveRepositories) => Promise<string | null>) => {
        signal?.throwIfAborted();
        if (options?.background !== true) return commit(repositories);
        return repositories.transaction(artifactId, async (transaction) => {
          // Restore can finish the group and a corrective edit can move its boundary.
          if (!(await isCurrent(transaction))) return null;
          signal?.throwIfAborted();
          return commit(transaction);
        });
      };
      const close = (transaction: LiveRepositories, revisionId: string | null) =>
        transaction.sealGroup({
          ...group,
          sealedAt: new Date(Math.max(at.getTime(), group.lastEditAt.getTime())),
          revisionId,
        });
      const steps = await repositories.listSteps(group.groupId);
      const firstStep = steps[0];
      if (firstStep === undefined && throughSequence === 0) {
        return publish(async (transaction) => {
          await close(transaction, null);
          signal?.throwIfAborted();
          return null;
        });
      }
      const read = (transaction: LiveRepositories) => readGroupState(transaction, group);
      const input =
        options?.background === true
          ? await repositories.transaction(artifactId, async (transaction) =>
              (await isCurrent(transaction)) ? read(transaction) : undefined,
            )
          : await read(repositories);
      if (input === undefined) return null;
      const { settings, committed } = input;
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
        ...(group.frozenSlots === undefined ? { slots: repositories } : {}),
      });
      signal?.throwIfAborted();
      const written = options?.written ?? [];
      let mayHaveCommitted = false;
      try {
        const sealed = await writeSnapshot(
          dependencies,
          repositories,
          artifactId,
          { ...snapshot, slots: group.frozenSlots ?? snapshot.slots },
          await repositories.latestSnapshotEntries(artifactId),
          written,
        );
        return await publish(async (transaction) => {
          if (sealed !== undefined) {
            await transaction.insertLiveSnapshot({
              ...sealed,
              actorId: firstStep.actorId,
              contributors: [...new Set(steps.map(({ actorId }) => actorId))],
            });
          }
          // The current board state may already cover later groups.
          if (settings.liveType !== 'board') {
            let compactState = snapshot.state;
            if (
              snapshot.replayState !== undefined &&
              (await transaction.readState(artifactId, throughSequence))?.state
                .committedSequence !== throughSequence
            ) {
              compactState = snapshot.replayState;
            }
            await transaction.compact({
              artifactId,
              epoch,
              state: compactState,
              throughSequence,
            });
          }
          const revisionId = sealed?.revisionId ?? null;
          await close(transaction, revisionId);
          signal?.throwIfAborted();
          mayHaveCommitted = true;
          return revisionId;
        });
      } finally {
        if (!mayHaveCommitted && options?.background === true) await discardWritten(written);
      }
    },
  };
}

async function readGroupState(repositories: LiveRepositories, group: LiveGroup) {
  const { artifactId, epoch, throughSequence = 0 } = group;
  const settings = await repositories.getSettings(artifactId);
  const board =
    settings?.liveType === 'board' ? await repositories.readFrozenBoardState(group) : undefined;
  const committed =
    board === undefined
      ? await repositories.readState(artifactId, throughSequence)
      : {
          state: {
            artifactId,
            epoch,
            state: board,
            committedSequence: throughSequence,
            compactedThroughSequence: throughSequence,
            updatedAt: group.lastEditAt,
          },
          tail: [],
        };
  return { settings, committed };
}
