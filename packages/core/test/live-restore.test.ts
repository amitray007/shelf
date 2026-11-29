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
});
