import { ArtifactNotFoundError, type LiveStateRepository, ShelfCoreError } from '@shelf/core';

import type { BoardEngine } from '../engines/tldraw/index.js';
import {
  boardSchema,
  boardSnapshotSource,
  decodeBoardSnapshot,
} from '../engines/tldraw/snapshot.js';
import type { LiveContentAdapter } from './registry.js';

export function createBoardContentAdapter(
  repository: LiveStateRepository,
  apply: BoardEngine['applyBoardOperations'],
): LiveContentAdapter {
  return {
    async read(settings, format) {
      if (format !== 'json' && format !== 'tldr')
        throw new ShelfCoreError('INVALID_REQUEST', 'Boards support json and tldr.', {
          retryable: false,
        });
      const { artifactId } = settings;
      const committed = await repository.readState(artifactId);
      if (committed === undefined) throw new ArtifactNotFoundError();
      if (format === 'tldr') {
        const room = decodeBoardSnapshot(committed.state.state);
        return {
          apiVersion: 'v1',
          artifactId,
          format,
          content: {
            tldrawFileFormatVersion: 1,
            schema: room.schema ?? boardSchema.serialize(),
            records: room.documents.map(({ state }) => state),
          },
        };
      }
      const snapshot = await boardSnapshotSource.snapshot({
        settings,
        ...committed,
        sequence: committed.state.committedSequence,
      });
      return {
        apiVersion: 'v1',
        artifactId,
        format,
        content: JSON.parse(Buffer.from(snapshot.content).toString('utf8')) as unknown,
      };
    },
    async edit(context, request) {
      if (request.liveType !== 'board' || request.idempotencyKey === undefined)
        throw new ShelfCoreError('INVALID_REQUEST', 'Board edits require an idempotency key.', {
          retryable: false,
        });
      const { artifactId, epoch } = context.settings;
      const name = await context.actorName();
      context.signal.throwIfAborted();
      const committed = await apply({
        artifactId,
        expectedEpoch: epoch,
        actorId: context.actorId,
        authority: context.authority,
        operations: request.operations,
        idempotencyKey: request.idempotencyKey,
        name,
        ...(request.status === undefined ? {} : { status: request.status }),
      });
      return { apiVersion: 'v1', artifactId, ...committed };
    },
  };
}
