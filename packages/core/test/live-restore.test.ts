import { LIVE_SNAPSHOT_FILES } from '@shelf/contracts';
import { describe, expect, it, vi } from 'vitest';

import { createLiveRestoreService, type LiveRepositories } from '../src/index.js';

describe('live restore identity', () => {
  it('checks the stored source before replaying a matching key', async () => {
    const artifactId = 'artifact';
    const findRestore = vi.fn(async () => ({
      artifactId,
      sourceRevisionId: 'source',
      revisionId: 'restored',
      previousEpoch: 1,
      epoch: 2,
    }));
    const repositories = {
      findRestore,
      async transaction<Result>(
        _artifactId: string,
        work: (repository: LiveRepositories) => Promise<Result>,
      ) {
        return work(repositories as unknown as LiveRepositories);
      },
    } as unknown as LiveRepositories;
    const onEpochChanged = vi.fn();
    const restore = createLiveRestoreService({
      repositories,
      sealer: { freeze: vi.fn(), seal: vi.fn() },
      contentReader: { read: vi.fn() },
      now: () => new Date(0),
      onEpochChanged,
    });
    const request = { artifactId, actorId: 'owner', idempotencyKey: 'key', epoch: 2 };
    await expect(
      restore.restore({ ...request, revisionId: 'another-source' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(findRestore).toHaveBeenCalledWith({
      artifactId,
      actorId: 'owner',
      idempotencyKey: 'key',
    });
    await expect(restore.restore({ ...request, revisionId: 'source' })).resolves.toEqual({
      artifactId,
      revisionId: 'restored',
      previousEpoch: 1,
      epoch: 2,
      replayed: true,
    });
    expect(onEpochChanged).not.toHaveBeenCalled();
  });

  it('rechecks the human edit lock after reading the source state', async () => {
    let editMode = 'open';
    let inTransaction = false;
    const bumpEpoch = vi.fn();
    const repositories = {
      getSettings: vi.fn(() => ({ epoch: 1, editMode })),
      readLiveSnapshot: vi.fn(() => ({
        entries: [
          {
            path: LIVE_SNAPSHOT_FILES.state,
            kind: 'file',
            content: {
              byteCount: 0,
              contentHash:
                'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            },
          },
        ],
      })),
      bumpEpoch,
      async transaction<Result>(
        _artifactId: string,
        work: (repository: LiveRepositories) => Promise<Result>,
      ) {
        inTransaction = true;
        try {
          return await work(repositories as unknown as LiveRepositories);
        } finally {
          inTransaction = false;
        }
      },
    } as unknown as LiveRepositories;
    const restore = createLiveRestoreService({
      repositories,
      sealer: { freeze: vi.fn(), seal: vi.fn() },
      contentReader: {
        async read() {
          expect(inTransaction).toBe(false);
          editMode = 'locked';
          return ReadableStream.from<Uint8Array>([]);
        },
      },
      now: () => new Date(0),
      onEpochChanged: vi.fn(),
    });

    await expect(
      restore.restore({
        artifactId: 'artifact',
        actorId: 'owner',
        epoch: 1,
        revisionId: 'source',
        requireOpen: true,
      }),
    ).rejects.toMatchObject({ code: 'LIVE_ARTIFACT_LOCKED' });
    expect(bumpEpoch).not.toHaveBeenCalled();
  });
});
