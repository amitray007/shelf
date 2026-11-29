import {
  type ContentReader,
  type ContentStore,
  createLiveGroupingService,
  createLiveSealer,
  type LiveRepositories,
  type LiveSnapshotSource,
} from '@shelf/core';

import { createLiveSnapshotSource } from '../live/snapshot.js';

export async function sealAllLiveGroups(options: {
  installationId: string;
  offlineConfirmation: string;
  repositories: LiveRepositories;
  contentStore: ContentStore;
  contentReader: ContentReader;
  source?: LiveSnapshotSource;
  now?: () => Date;
}): Promise<{ status: 'sealed'; revisionIds: string[] }> {
  if (options.offlineConfirmation !== options.installationId) {
    throw new Error('The offline confirmation does not match this installation.');
  }
  const source = options.source ?? createLiveSnapshotSource(options);
  const grouping = createLiveGroupingService({
    repositories: options.repositories,
    sealer: createLiveSealer({ ...options, source }),
    now: options.now ?? (() => new Date()),
    schedule() {
      throw new Error('Offline sealing does not schedule live edits.');
    },
    onError(error) {
      throw error;
    },
  });
  return {
    status: 'sealed',
    revisionIds: await grouping.sweepOrphans(options.installationId, { offline: true }),
  };
}
