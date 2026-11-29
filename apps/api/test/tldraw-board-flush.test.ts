import { LIVE_LIMITS } from '@shelf/contracts';
import type { LiveGroupingService, LiveRepositories } from '@shelf/core';
import { PageRecordType } from '@tldraw/tlschema';
import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { BoardRoom } from '../src/live/engines/tldraw/room.js';
import * as snapshots from '../src/live/engines/tldraw/snapshot.js';

function page(name: string, padding = '') {
  return PageRecordType.create({
    id: PageRecordType.createId(name),
    name,
    index: 'a2' as never,
    meta: { padding },
  });
}

function setup(state: Uint8Array) {
  const artifactId = 'art_0123456789abcdefghijkl';
  const now = () => new Date();
  const commitSnapshot = vi.fn<LiveRepositories['commitSnapshot']>(
    async ({ expectedSequence }) => expectedSequence + 1,
  );
  const repositories = {
    commitSnapshot,
    async transaction<T>(_artifact: string, work: (repo: LiveRepositories) => Promise<T>) {
      return work(repositories);
    },
  } as LiveRepositories;
  const recordUpdate = vi.fn<LiveGroupingService['recordUpdate']>(async () => undefined);
  const grouping = {
    async prepareUpdate() {},
    recordUpdate,
    async onCommittedUpdate() {},
  } as unknown as LiveGroupingService;
  const onError = vi.fn();
  const room = new BoardRoom(
    {
      state,
      artifactId,
      epoch: 0,
      committedSequence: 0,
      compactedThroughSequence: 0,
      updatedAt: now(),
    },
    { repositories, grouping, now, onError },
    () => undefined,
  );

  function attach(actorId: string) {
    const handlers = new Map<string, (data: Buffer, binary: boolean) => void>();
    const socket = {
      OPEN: 1,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
      on(event: string, handler: (data: Buffer, binary: boolean) => void) {
        handlers.set(event, handler);
      },
      off(event: string) {
        handlers.delete(event);
      },
    };
    room.attach(
      socket as unknown as WebSocket,
      { actorId, writable: true },
      new AbortController().signal,
      {
        binary: false,
        data: Buffer.from(
          JSON.stringify({
            type: 'connect',
            connectRequestId: actorId,
            protocolVersion: 8,
            lastServerClock: -1,
            schema: snapshots.boardSchema.serialize(),
          }),
        ),
      },
    );
    return {
      socket,
      sendRecord(clientClock: number, record: ReturnType<typeof page>) {
        handlers.get('message')?.(
          Buffer.from(
            JSON.stringify({
              type: 'push',
              clientClock,
              diff: { [record.id]: ['put', record] },
            }),
          ),
          false,
        );
      },
    };
  }
  return { room, attach, commitSnapshot, recordUpdate, onError };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('encodes once per actor batch and commits each actor at their own clock', async () => {
  vi.useFakeTimers();
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const first = fixture.attach('first');
  const second = fixture.attach('second');
  const encode = vi.spyOn(snapshots, 'encodeBoardSnapshot');
  try {
    first.sendRecord(1, page('one'));
    first.sendRecord(2, page('two'));
    first.sendRecord(3, page('three'));
    second.sendRecord(1, page('four'));
    second.sendRecord(2, page('five'));
    expect(encode).toHaveBeenCalledTimes(0);
    expect(fixture.commitSnapshot).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(encode).toHaveBeenCalledTimes(2);
    expect(fixture.recordUpdate.mock.calls.map(([, update]) => update.actorId)).toEqual([
      'first',
      'second',
    ]);
    const committed = fixture.commitSnapshot.mock.calls.map(([{ state }]) =>
      snapshots.decodeBoardSnapshot(state),
    );
    expect(committed.map(({ documentClock }) => documentClock)).toEqual([3, 5]);
    const addedPages = committed.map(({ documents }) =>
      documents.slice(-3).map(({ state: record }) => record.id),
    );
    expect(addedPages).toEqual([
      ['page:one', 'page:two', 'page:three'],
      ['page:three', 'page:four', 'page:five'],
    ]);
  } finally {
    fixture.room.close();
  }
});

it('closes an oversized browser batch at flush before committing state', async () => {
  vi.useFakeTimers();
  const base = snapshots.decodeBoardSnapshot(snapshots.emptyBoardSnapshot());
  base.documents.push({
    state: page('padding', 'x'.repeat(LIVE_LIMITS.stateBytes - 4_096)),
    lastChangedClock: 0,
  });
  const fixture = setup(snapshots.encodeBoardSnapshot(base));
  const { sendRecord, socket } = fixture.attach('editor');
  try {
    sendRecord(1, page('too-large', 'x'.repeat(4_096)));
    expect(fixture.room.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(fixture.room.closed).toBe(true);
    expect(socket.close).toHaveBeenCalledWith(4099, 'LIVE_STATE_TOO_LARGE');
    expect(fixture.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'LIVE_STATE_TOO_LARGE' }),
    );
    expect(fixture.commitSnapshot).toHaveBeenCalledTimes(0);
  } finally {
    fixture.room.close();
  }
});
