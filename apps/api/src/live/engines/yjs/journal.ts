import type { Document } from '@hocuspocus/server';
import type {
  LiveEpoch,
  LiveGroupingService,
  LiveRepositories,
  LiveStateRepository,
} from '@shelf/core';
import { replayYjsState, validateYjsUpdate } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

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
}

export interface YjsRoom extends LiveEpoch {
  document: Document;
  sequence: number;
  compacted: number;
  queue: Promise<unknown>;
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
    artifactId,
    epoch: stored.state.epoch,
    sequence: stored.state.committedSequence,
    compacted: stored.state.compactedThroughSequence,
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
  repository: Pick<LiveStateRepository, 'readState' | 'compact'>,
): Promise<void> {
  const stored = await repository.readState(key.artifactId);
  if (stored === undefined || stored.state.epoch !== key.epoch) {
    throw new Error('The live artifact epoch changed.');
  }
  if (stored.state.committedSequence === stored.state.compactedThroughSequence) return;
  const document = new Y.Doc();
  try {
    replayYjsState(document, stored);
    await repository.compact({
      ...key,
      throughSequence: stored.state.committedSequence,
      state: Y.encodeStateAsUpdate(document),
    });
  } finally {
    document.destroy();
  }
}

export async function commitYjsUpdate(
  room: YjsRoom,
  actorId: string,
  bytes: Uint8Array,
  options: JournalOptions,
  signal: AbortSignal,
  agent?: AgentWrite,
): Promise<number | undefined> {
  signal.throwIfAborted();
  if (bytes.byteLength > UPDATE_LIMIT) throw new Error('The Yjs update is too large.');
  const { artifactId, document, epoch } = room;
  const key = { artifactId, epoch };
  const conflicted = agent !== undefined && (!agent.planned || !agent.matches(document));
  const update = conflicted ? undefined : validateYjsUpdate(document, bytes);
  const changed = update !== undefined;
  if (!changed && agent === undefined) {
    const settings = await options.repositories.getSettings(artifactId);
    if (settings?.epoch !== epoch) throw new Error('The live artifact epoch changed.');
    return isEmptyYjsUpdate(bytes) ? undefined : room.sequence;
  }

  const at = new Date();
  const committed = await options.repositories.transaction(artifactId, async (repository) => {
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
    const sequence = changed ? await repository.append({ ...key, actorId, update }) : room.sequence;
    if (changed && sequence !== room.sequence + 1)
      throw new Error('The room missed a committed update.');
    const event = { ...key, sequence, actorId, at };
    if (changed) await options.recordUpdate(repository, event);
    const operation =
      agent === undefined
        ? undefined
        : await repository.recordProgress({
            ...agent.operation,
            committedProgress: conflicted ? agent.operation.committedProgress : agent.progress,
            status: conflicted ? 'conflict' : agent.final ? 'complete' : 'pending',
          });
    return { event, operation };
  });

  if (changed) {
    room.sequence = committed.event.sequence;
    Y.applyUpdate(document, update, { source: 'local', skipStoreHooks: true });
    try {
      void Promise.resolve(options.updates.onCommittedUpdate(committed.event)).catch(
        options.reportError ?? (() => undefined),
      );
    } catch (error) {
      options.reportError?.(error);
    }
  }
  if (agent !== undefined && committed.operation !== undefined)
    agent.done.resolve(committed.operation);

  if (room.sequence - room.compacted >= COMPACT_INTERVAL) {
    try {
      await options.repositories.transaction(artifactId, (repository) =>
        compactYjsState(key, repository),
      );
      room.compacted = room.sequence;
    } catch (error) {
      options.reportError?.(error);
    }
  }
  return conflicted ? undefined : committed.event.sequence;
}
