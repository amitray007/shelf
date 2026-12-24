import type { Document } from '@hocuspocus/server';
import { LIVE_UPDATE_TOO_LARGE_NOTICE } from '@shelf/contracts';
import type {
  LiveEpoch,
  LiveGroupingService,
  LiveMemberAuthority,
  LiveRepositories,
  LiveSettings,
} from '@shelf/core';
import { ShelfCoreError } from '@shelf/core';
import { liveDocField } from '@shelf/core/live/doc';
import { validateSheetTransition } from '@shelf/core/live/sheets';
import { liveSlidesField, type JSONContent } from '@shelf/core/live/slides';
import { assertDeclaredSheetSlots, sheetError } from '../../sheets/operations.js';
import { replayYjsState, YjsUpdateValidator } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

import { changedCharts, validateChartReferences } from '../../content/charts.js';
import {
  assertImageBindingsUnchanged,
  assertRichTextSnapshotLimits,
  prepareImageUpdate,
  richTextImageSources,
  type RichTextImageCapture,
} from '../../content/images.js';
import { readRichText } from '../../content/rich-text.js';
import { validateDataTile, validateDataTransition } from '../../data/operations.js';
import { readDocForRepair, validateDocRepair } from '../../edits/doc.js';
import type { AgentWrite } from './agent.js';
import type { PresencePeer } from './presence.js';
import { isEmptyYjsUpdate } from './wire.js';

const UPDATE_LIMIT = 1024 * 1024;
const COMPACT_INTERVAL = 64;

export interface LiveUpdateSink {
  onCommittedUpdate(
    input: LiveEpoch & { sequence: number; actorId: string; at: Date },
  ): Promise<void>;
}

export interface JournalOptions {
  repositories: Pick<
    LiveRepositories,
    'readState' | 'transaction' | 'beginOperation' | 'getSettings'
  >;
  updates: LiveUpdateSink;
  recordUpdate: LiveGroupingService['recordUpdate'];
  reportError?(error: unknown): void;
  commitTimeoutMs?: number;
  captureImages?: RichTextImageCapture;
}

export interface YjsRoom extends LiveEpoch {
  document: Document;
  validation: YjsUpdateValidator;
  sequence: number;
  lastCompactCheck: number;
  queue: Promise<unknown>;
  settings?: Promise<LiveSettings | undefined> | undefined;
  imageSources?: ReadonlyMap<string, string>;
  awarenessOwners: Map<number, PresencePeer>;
}

export async function loadRoom(
  document: Document,
  artifactId: string,
  options: JournalOptions,
): Promise<YjsRoom> {
  const stored = await options.repositories.readState(artifactId);
  if (stored === undefined) throw new Error('The live state is missing.');
  replayYjsState(document, stored);
  return {
    document,
    validation: new YjsUpdateValidator(document),
    artifactId,
    epoch: stored.state.epoch,
    sequence: stored.state.committedSequence,
    lastCompactCheck: stored.state.compactedThroughSequence,
    queue: Promise.resolve(),
    awarenessOwners: new Map(),
  };
}

export function withYjsRoom<T>(room: YjsRoom, work: () => Promise<T>): Promise<T> {
  const result = room.queue.then(work);
  room.queue = result.catch(() => undefined);
  return result;
}

export async function compactYjsState(
  key: LiveEpoch,
  repository: Pick<LiveRepositories, 'readState' | 'compact' | 'getFrozenGroup'>,
): Promise<void> {
  const boundary = (await repository.getFrozenGroup(key.artifactId))?.throughSequence;
  const stored = await repository.readState(key.artifactId, boundary);
  if (stored === undefined || stored.state.epoch !== key.epoch) {
    throw new Error('The live artifact epoch changed.');
  }
  // Keep the journal needed to reconstruct the oldest frozen group.
  const throughSequence = boundary ?? stored.state.committedSequence;
  if (throughSequence <= stored.state.compactedThroughSequence) return;
  const document = new Y.Doc();
  try {
    replayYjsState(document, stored);
    await repository.compact({
      ...key,
      throughSequence,
      state: Y.encodeStateAsUpdate(document),
    });
  } finally {
    document.destroy();
  }
}

async function roomSettings(room: YjsRoom, options: JournalRuntime) {
  room.settings ??= withDeadline(
    options.commitTimeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS,
    new ShelfCoreError('SERVICE_UNAVAILABLE', 'The room settings lookup timed out.', {
      retryable: true,
    }),
    () => options.track(options.repositories.getSettings(room.artifactId)),
  );
  const settings = room.settings;
  try {
    return await settings;
  } catch (error) {
    if (room.settings === settings) room.settings = undefined;
    throw error;
  }
}

export const DEFAULT_COMMIT_TIMEOUT_MS = 3_000;

export class YjsCommitTimeoutError extends ShelfCoreError {
  constructor(committedProgress?: number) {
    super('SERVICE_UNAVAILABLE', 'The live commit timed out.', {
      retryable: true,
      ...(committedProgress === undefined ? {} : { committedProgress }),
    });
    this.name = 'YjsCommitTimeoutError';
  }
}

export class YjsUpdateRejectedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'YjsUpdateRejectedError';
  }
}

export function isYjsValidationError(error: unknown): error is ShelfCoreError {
  return (
    error instanceof ShelfCoreError &&
    (error.code === 'INVALID_REQUEST' || error.code === 'LIVE_STATE_TOO_LARGE')
  );
}

export async function withDeadline<T>(
  timeoutMs: number,
  error: Error,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort(error);
    deadline.reject(error);
  }, timeoutMs);
  try {
    return await Promise.race([work(controller.signal), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

interface JournalRuntime extends JournalOptions {
  track<T>(work: Promise<T>): Promise<T>;
  invalidate(room: YjsRoom): void;
}

async function roomTransaction<T>(
  room: YjsRoom,
  options: JournalRuntime,
  work: (repository: LiveRepositories) => Promise<T>,
  committedProgress?: number,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await withDeadline(
      options.commitTimeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS,
      new YjsCommitTimeoutError(committedProgress),
      (deadline) =>
        options.track(
          options.repositories.transaction(room.artifactId, async (repository) => {
            deadline.throwIfAborted();
            const result = await work(repository);
            deadline.throwIfAborted();
            return result;
          }),
        ),
    );
  } catch (error) {
    if (error instanceof YjsUpdateRejectedError || isYjsValidationError(error)) throw error;
    // The transaction rolled back, so the room still matches the committed state.
    if (signal?.aborted && error === signal.reason) throw error;
    options.invalidate(room);
    if (error instanceof ShelfCoreError) throw error;
    throw new ShelfCoreError('SERVICE_UNAVAILABLE', 'The live commit failed.', {
      retryable: true,
      ...(committedProgress === undefined ? {} : { committedProgress }),
      cause: error,
    });
  }
}

export async function commitYjsUpdate(
  room: YjsRoom,
  authority: LiveMemberAuthority,
  bytes: Uint8Array,
  options: JournalRuntime,
  signal: AbortSignal,
  agent?: AgentWrite,
): Promise<number | undefined> {
  signal.throwIfAborted();

  const { artifactId, document, epoch, validation } = room;
  const { actorId } = authority;
  const key = { artifactId, epoch };
  const settings = await roomSettings(room, options);
  signal.throwIfAborted();
  if (settings?.epoch !== epoch) throw new Error('The live artifact no longer permits this edit.');
  // An empty sync reply must let editors load legacy state before they can repair it.
  if (agent === undefined && isEmptyYjsUpdate(bytes)) return undefined;
  if (bytes.byteLength > UPDATE_LIMIT)
    throw new YjsUpdateRejectedError(LIVE_UPDATE_TOO_LARGE_NOTICE);
  let sheetSlots: Set<string> | undefined;
  let tiles: ReturnType<typeof validateDataTransition> = [];
  let charts: ReturnType<typeof changedCharts> = [];
  let imageSources: ReadonlyMap<string, string> | undefined;
  const validate = (candidate: Y.Doc, capturedImages = false) => {
    switch (settings.liveType) {
      case 'sheet':
        try {
          sheetSlots = validateSheetTransition(document, candidate, agent === undefined);
        } catch (error) {
          sheetError(error);
        }
        break;
      case 'data':
        tiles = validateDataTransition(document, candidate);
        break;
      case 'doc':
      case 'slides': {
        if (!capturedImages) assertImageBindingsUnchanged(document, candidate);
        const node =
          settings.liveType === 'doc' && agent?.steps.every((step) => step.repairsDoc)
            ? validateDocRepair(document, candidate)
            : readRichText(candidate, settings.liveType);
        const richText = node.toJSON() as JSONContent;
        imageSources = richTextImageSources(richText);
        assertRichTextSnapshotLimits(candidate, richText, imageSources);
        charts = changedCharts(
          document,
          candidate,
          settings.liveType === 'doc' ? liveDocField : liveSlidesField,
        );
        break;
      }
      // no default
    }
  };
  let images: Awaited<ReturnType<typeof prepareImageUpdate>>;
  const discardStagedUpdate = (error: unknown): never => {
    validation.reset();
    if (images?.assets !== undefined)
      options.track(images.assets.discardAfterFailure(options.repositories, artifactId));
    throw error;
  };

  const stage = (edit: Parameters<typeof validation.stage>[0], captured = false) => {
    try {
      return validation.stage(edit, (candidate) => validate(candidate, captured));
    } catch (error) {
      if (agent !== undefined || isYjsValidationError(error)) throw error;
      throw new YjsUpdateRejectedError(
        error instanceof Error &&
          ['The live state exceeds 10 MiB.', 'The Yjs update has missing dependencies.'].includes(
            error.message,
          )
          ? error.message
          : 'The edit could not be applied to the current document.',
        error,
      );
    }
  };
  const { planned, update: validated } = stage(agent?.steps ?? bytes);
  const conflicted = !planned;
  const capture = options.captureImages;
  const kind = settings.liveType;
  try {
    if (agent !== undefined && validated !== undefined && validated.byteLength > UPDATE_LIMIT)
      throw new YjsUpdateRejectedError(LIVE_UPDATE_TOO_LARGE_NOTICE);
    if (
      validated !== undefined &&
      imageSources !== undefined &&
      (kind === 'doc' || kind === 'slides')
    ) {
      images = await prepareImageUpdate(
        document,
        validated,
        imageSources,
        () =>
          (room.imageSources ??= richTextImageSources(
            (kind === 'doc'
              ? readDocForRepair(document)
              : readRichText(document, kind)
            ).toJSON() as JSONContent,
          )),
        capture === undefined
          ? undefined
          : (candidate, introduced) =>
              capture(
                candidate,
                introduced,
                {
                  installationId: authority.installationId,
                  actorId: authority.actorId,
                  ...(authority.kind === 'access-credential' ? { credentialId: authority.id } : {}),
                },
                signal,
                agent === undefined && authority.kind === 'human-session' ? kind : undefined,
              ),
      );
      if (images !== undefined && images.update !== validated) {
        if (images.update.byteLength > UPDATE_LIMIT)
          throw new YjsUpdateRejectedError(LIVE_UPDATE_TOO_LARGE_NOTICE);
        // Rebuild from the committed state so the shadow validates the exact journal entry.
        validation.reset();
        stage(images.update, true);
      }
    }
  } catch (error) {
    discardStagedUpdate(error);
  }
  const update = images?.update ?? validated;
  const changed = update !== undefined;
  if (!changed && agent === undefined) return room.sequence;

  const at = new Date();
  const committed = await roomTransaction(
    room,
    options,
    async (repository) => {
      if (
        authority.kind === 'human-session' &&
        (await repository.getSettings(artifactId))?.editMode !== 'open'
      )
        throw new YjsUpdateRejectedError('This artifact is locked for browser edits.');
      signal.throwIfAborted();
      if (agent !== undefined) {
        const current = await repository.beginOperation(agent.operation);
        if (!changed) {
          const stored = await repository.readState(artifactId);
          if (stored?.state.committedSequence !== room.sequence)
            throw new Error('The room missed a committed update.');
        }
        if (
          current.status !== 'pending' ||
          current.committedProgress !== agent.operation.committedProgress
        ) {
          throw new Error('The agent edit progress changed.');
        }
      }
      if (sheetSlots !== undefined)
        await assertDeclaredSheetSlots(repository, artifactId, sheetSlots);
      for (const tile of tiles) await validateDataTile(tile, artifactId, repository);
      await validateChartReferences(charts, artifactId, repository);
      const retained = await images?.assets?.register(repository, key);
      const sequence = changed
        ? await repository.append({ ...key, actorId, update })
        : room.sequence;
      if (changed && sequence !== room.sequence + 1)
        throw new Error('The room missed a committed update.');
      const event = { ...key, sequence, actorId, at };
      if (changed) await options.recordUpdate(repository, event);
      const operation =
        agent === undefined
          ? undefined
          : await repository.recordProgress({
              ...agent.operation,
              committedSequence: sequence,
              committedProgress: conflicted ? agent.operation.committedProgress : agent.progress,
              status: conflicted ? 'conflict' : agent.final ? 'complete' : 'pending',
            });
      return { event, operation, retained };
    },
    agent?.operation.committedProgress,
    signal,
  ).catch(discardStagedUpdate);
  if (images?.assets !== undefined && committed.retained !== undefined)
    options.track(images.assets.discard(committed.retained));

  if (changed) {
    room.sequence = committed.event.sequence;
    if (imageSources !== undefined) room.imageSources = imageSources;
    Y.applyUpdate(document, update, { source: 'local', skipStoreHooks: true });
    options.track(
      Promise.resolve()
        .then(() => options.updates.onCommittedUpdate(committed.event))
        .catch((error: unknown) => options.reportError?.(error)),
    );
  }
  if (agent !== undefined && committed.operation !== undefined)
    agent.done.resolve(committed.operation);

  if (room.sequence - room.lastCompactCheck >= COMPACT_INTERVAL) {
    try {
      await roomTransaction(room, options, (repository) => compactYjsState(key, repository));
      room.lastCompactCheck = room.sequence;
    } catch (error) {
      options.reportError?.(error);
      throw error;
    }
  }
  return conflicted ? undefined : committed.event.sequence;
}
