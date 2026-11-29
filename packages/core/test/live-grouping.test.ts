import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createLiveGroupingService,
  type LiveGroup,
  type LiveRepositories,
  ShelfCoreError,
} from '../src/index.js';

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const epoch = { artifactId: 'artifact', epoch: 1 };
  let current: LiveGroup | undefined;
  let frozen = false;
  const repositories = {
    async transaction<Result>(
      _artifactId: string,
      work: (repos: LiveRepositories) => Promise<Result>,
    ) {
      return work(repositories as unknown as LiveRepositories);
    },
    async listOpenGroups() {
      return current === undefined ? [] : [current];
    },
    async getOpenGroup() {
      return frozen ? undefined : current;
    },
    async getFrozenGroup() {
      return frozen ? current : undefined;
    },
    async freezeGroup(group: LiveGroup) {
      frozen = true;
      return group;
    },
    async getSettings() {
      return epoch;
    },
    async lastGroupedSequence() {
      return current?.throughSequence ?? 1;
    },
  } as unknown as LiveRepositories;
  const seal = vi.fn(async () => {
    current = undefined;
    frozen = false;
    return 'revision';
  });
  const onError = vi.fn();
  const grouping = createLiveGroupingService({
    repositories,
    sealer: {
      seal,
      freeze: (repos, group) => repos.freezeGroup(group, []),
      discardWritten: vi.fn(),
    },
    onError,
    now: () => new Date(),
    schedule(delay, run) {
      const timer = setTimeout(run, delay);
      return () => clearTimeout(timer);
    },
    options: { idleMs: 2000, maxWindowMs: 5000 },
  });
  function setGroup(openedAt: number, lastEditAt: number) {
    frozen = false;
    current = {
      ...epoch,
      groupId: 'group',
      throughSequence: 1,
      openedAt: new Date(openedAt),
      lastEditAt: new Date(lastEditAt),
      sealedAt: null,
      sealedRevisionId: null,
    };
  }
  const notify = () =>
    grouping.onCommittedUpdate({
      ...epoch,
      actorId: 'owner',
      sequence: 1,
      at: new Date(),
    });
  return {
    grouping,
    repositories,
    seal,
    onError,
    setGroup,
    notify,
    clearGroup() {
      current = undefined;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('live grouping timers', () => {
  it('stops automatic seal retries when the artifact goes to Trash', async () => {
    const { setGroup, clearGroup, notify, seal, onError } = fixture();
    setGroup(0, 500);
    seal.mockImplementationOnce(async () => {
      clearGroup();
      throw new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The artifact is in Trash.', {
        retryable: false,
      });
    });
    await notify();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onError).not.toHaveBeenCalled();
    expect(seal).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('seals a recent committed orphan before returning', async () => {
    const { grouping, seal, setGroup } = fixture();
    setGroup(0, 500);
    await expect(grouping.sweepOrphans('installation')).resolves.toEqual(['revision']);
    expect(seal).toHaveBeenCalledOnce();
  });

  it('seals an idle orphan immediately and an offline group before its idle gap', async () => {
    const { grouping, seal, setGroup } = fixture();
    setGroup(-2000, -1000);
    await expect(grouping.sweepOrphans('installation')).resolves.toEqual(['revision']);
    setGroup(1000, 1000);
    await expect(grouping.sweepOrphans('installation', { offline: true })).resolves.toEqual([
      'revision',
    ]);
    expect(seal).toHaveBeenCalledTimes(2);
  });

  it('reschedules on an update and retries a failed timed seal after one second', async () => {
    const { seal, setGroup, notify, onError } = fixture();
    setGroup(1000, 1000);
    await notify();
    await vi.advanceTimersByTimeAsync(1000);
    setGroup(1000, 2000);
    await notify();
    const error = new Error('storage busy');
    seal.mockRejectedValueOnce(error);
    await vi.advanceTimersByTimeAsync(1999);
    expect(seal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(error);
    await vi.advanceTimersByTimeAsync(999);
    expect(seal).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(seal).toHaveBeenCalledTimes(2);
  });

  it('caps exponential retries when sealing keeps failing', async () => {
    const { seal, setGroup, notify } = fixture();
    setGroup(1000, 1000);
    seal.mockRejectedValue(new Error('storage busy'));
    await notify();
    await vi.advanceTimersByTimeAsync(2000);
    expect(seal).toHaveBeenCalledTimes(1);
    for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(seal).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(seal).toHaveBeenCalledTimes(index + 2);
    }
  });

  it('cancels timers when closed', async () => {
    const { grouping, seal, setGroup, notify } = fixture();
    setGroup(1000, 1000);
    await notify();
    grouping.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(seal).not.toHaveBeenCalled();
  });

  it('does not start another database read when closing during commit follow-up', async () => {
    const { grouping, repositories, notify } = fixture();
    const frozen = Promise.withResolvers<LiveGroup | undefined>();
    vi.spyOn(repositories, 'getFrozenGroup').mockReturnValueOnce(frozen.promise);
    const readOpenGroup = vi.spyOn(repositories, 'getOpenGroup');

    const followUp = notify();
    grouping.close();
    frozen.resolve(undefined);

    await followUp;
    expect(readOpenGroup).not.toHaveBeenCalled();
  });
});
