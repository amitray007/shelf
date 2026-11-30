import { createHash } from 'node:crypto';

import { LIVE_LIMITS, LIVE_SNAPSHOT_FILES } from '@shelf/contracts';

import { ShelfCoreError } from '../../errors.js';
import type { ContentReader, SealedContent } from '../../publishing/ports.js';
import { createOpaqueId } from '../../publishing/publish.js';
import type { LiveEpoch, LiveRepositories } from '../model.js';
import type { LiveSealer } from '../sealing/service.js';

const MAX_RESTORE_SEALS = 3;

export interface LiveEpochChanged extends LiveEpoch {
  previousEpoch: number;
  revisionId: string;
}

export interface LiveRestoreKey {
  artifactId: string;
  actorId: string;
  idempotencyKey: string;
}

export interface LiveRestoreRecords {
  findRestore(
    key: LiveRestoreKey,
  ): Promise<(LiveEpochChanged & { sourceRevisionId: string }) | undefined>;
  recordRestore(
    key: LiveRestoreKey,
    sourceRevisionId: string,
    result: LiveEpochChanged,
  ): Promise<void>;
}

interface LiveRestoreDependencies {
  repositories: LiveRepositories;
  sealer: LiveSealer;
  contentReader: ContentReader;
  now: () => Date;
  onEpochChanged: (event: LiveEpochChanged) => void;
  generateRevisionId?: () => string;
}

export interface LiveRestoreService {
  restore(
    input: LiveEpoch & {
      revisionId: string;
      actorId: string;
      idempotencyKey?: string;
      requireOpen?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<LiveEpochChanged & { replayed: boolean }>;
}

function assertRestoreActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ShelfCoreError('REQUEST_CANCELLED', 'The live restore was cancelled.', {
      retryable: true,
      cause: signal.reason,
    });
  }
}

async function readState(
  reader: ContentReader,
  descriptor: SealedContent,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (descriptor.byteCount > LIVE_LIMITS.stateBytes) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The restored live state exceeds its limit.', {
      retryable: false,
    });
  }
  const result = new Uint8Array(descriptor.byteCount);
  const hash = createHash('sha256');
  let offset = 0;
  for await (const bytes of await reader.read(descriptor, signal === undefined ? {} : { signal })) {
    assertRestoreActive(signal);
    if (offset + bytes.byteLength > result.byteLength) {
      throw new ShelfCoreError(
        'CONTENT_UNAVAILABLE',
        'The restored state exceeds its recorded size.',
        { retryable: true },
      );
    }
    hash.update(bytes);
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  if (offset !== result.byteLength || `sha256:${hash.digest('hex')}` !== descriptor.contentHash) {
    throw new ShelfCoreError(
      'CONTENT_UNAVAILABLE',
      'The restored state failed content verification.',
      { retryable: true },
    );
  }
  return result;
}

export function createLiveRestoreService(
  dependencies: LiveRestoreDependencies,
): LiveRestoreService {
  const {
    repositories,
    sealer,
    contentReader,
    now,
    onEpochChanged,
    generateRevisionId = () => createOpaqueId('rev'),
  } = dependencies;
  return {
    async restore({
      artifactId,
      epoch,
      revisionId: sourceRevisionId,
      actorId,
      idempotencyKey,
      requireOpen,
      signal,
    }) {
      assertRestoreActive(signal);
      const key =
        idempotencyKey === undefined ? undefined : { artifactId, actorId, idempotencyKey };
      async function replay(records: LiveRestoreRecords) {
        if (key !== undefined) {
          const existing = await records.findRestore(key);
          if (existing !== undefined) {
            const { sourceRevisionId: originalSource, ...result } = existing;
            if (originalSource !== sourceRevisionId) {
              throw new ShelfCoreError(
                'IDEMPOTENCY_CONFLICT',
                'The key already identifies a different request.',
                { retryable: false },
              );
            }
            return { ...result, replayed: true };
          }
        }
      }
      async function assertWritable(transaction: LiveRepositories) {
        const settings = await transaction.getSettings(artifactId);
        if (settings?.epoch !== epoch) {
          throw new ShelfCoreError('LIVE_EDIT_CONFLICT', 'The live artifact epoch changed.', {
            retryable: false,
          });
        }
        if (requireOpen && settings.editMode === 'locked') {
          throw new ShelfCoreError('LIVE_ARTIFACT_LOCKED', 'The live artifact is locked.', {
            retryable: false,
          });
        }
      }

      const plan = await repositories.transaction(artifactId, async (transaction) => {
        assertRestoreActive(signal);
        const existing = await replay(transaction);
        if (existing !== undefined) return { existing };
        await assertWritable(transaction);
        const source = await transaction.readLiveSnapshot(artifactId, sourceRevisionId);
        const stateFile = source?.entries.find(({ path }) => path === LIVE_SNAPSHOT_FILES.state);
        if (source === undefined || stateFile?.kind !== 'file') {
          throw new ShelfCoreError('REVISION_NOT_FOUND', 'The live revision was not found.', {
            retryable: false,
          });
        }
        return { source, stateContent: stateFile.content };
      });
      if (plan.existing !== undefined) return plan.existing;
      const { source } = plan;
      const state = await readState(contentReader, plan.stateContent, signal).catch((error) => {
        assertRestoreActive(signal);
        throw error;
      });

      for (let sealed = 0; ; sealed += 1) {
        assertRestoreActive(signal);
        const next = await repositories.transaction(artifactId, async (transaction) => {
          assertRestoreActive(signal);
          const prior = await replay(transaction);
          if (prior !== undefined) return { result: prior };
          await assertWritable(transaction);
          const frozen = await transaction.getFrozenGroup(artifactId);
          const pending = frozen ?? (await transaction.getOpenGroup(artifactId));
          assertRestoreActive(signal);
          if (pending !== undefined) {
            // Keep storage I/O outside the lock and leave remaining edits for a retry.
            if (sealed >= MAX_RESTORE_SEALS) {
              throw new ShelfCoreError(
                'LIVE_EDIT_CONFLICT',
                'Live edits are still arriving. Retry the restore.',
                { retryable: true },
              );
            }
            const group = frozen ?? (await sealer.freeze(transaction, pending));
            assertRestoreActive(signal);
            return { group };
          }
          // Restore reuses the immutable revision objects. Live slot versions keep their current data.
          const nextEpoch = await transaction.bumpEpoch({ artifactId, epoch, state });
          const revisionId = generateRevisionId();
          await transaction.insertLiveSnapshot({
            ...source,
            revisionId,
            actorId,
            sourceRevisionId,
            contributors: [actorId],
          });
          const result = { artifactId, epoch: nextEpoch, previousEpoch: epoch, revisionId };
          if (key !== undefined) await transaction.recordRestore(key, sourceRevisionId, result);
          assertRestoreActive(signal);
          return { result: { ...result, replayed: false } };
        });
        if (next.result !== undefined) {
          const { replayed, ...event } = next.result;
          if (!replayed) onEpochChanged(event);
          return next.result;
        }
        await sealer
          .seal(repositories, next.group, now(), {
            background: true,
            ...(signal === undefined ? {} : { signal }),
          })
          .catch((error) => {
            assertRestoreActive(signal);
            throw error;
          });
      }
    },
  };
}
