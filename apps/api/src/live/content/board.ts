import { ArtifactNotFoundError, type LiveStateRepository, ShelfCoreError } from '@shelf/core';

import { boardSnapshotSource } from '../engines/tldraw/snapshot.js';
import type { LiveContentAdapter } from './registry.js';

export function createBoardContentAdapter(repository: LiveStateRepository): LiveContentAdapter {
  return {
    async read(settings, format) {
      if (format !== 'json')
        throw new ShelfCoreError('INVALID_REQUEST', 'Boards support json.', { retryable: false });
      const { artifactId } = settings;
      const committed = await repository.readState(artifactId);
      if (committed === undefined) throw new ArtifactNotFoundError();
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
    edit() {
      return Promise.reject(
        new ShelfCoreError('LIVE_TYPE_UNAVAILABLE', 'Board operations are unavailable here.', {
          retryable: false,
        }),
      );
    },
  };
}
