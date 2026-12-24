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

  function attach(actorId: string, reconnect?: { roomId: string; resyncOnRoomChange?: boolean }) {
    const handlers = new Map<string, (data: Buffer, binary: boolean) => void>();
    const socket = {
      OPEN: 1,
      CLOSING: 2,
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
            ...reconnect,
          }),
        ),
      },
    );
    return {
      socket,
      sendText: (text: string) => handlers.get('message')?.(Buffer.from(text), false),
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

it('requests a fresh sync client when an editor reconnects to a replacement room', () => {
  const original = setup(snapshots.emptyBoardSnapshot());
  const replacement = setup(snapshots.emptyBoardSnapshot());
  try {
    const initial = original.attach('editor');
    const { data } = JSON.parse(initial.socket.send.mock.lastCall?.[0] as string) as {
      data: { roomId: string };
    };
    const reconnect = { roomId: data.roomId, resyncOnRoomChange: true };
    const sameRoom = original.attach('editor', reconnect);
    expect(JSON.parse(sameRoom.socket.send.mock.calls[0]?.[0] as string)).toMatchObject({
      type: 'connect',
    });

    const stale = replacement.attach('editor', reconnect);
    expect(stale.socket.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: 'custom', data: { type: 'board-resync' } }),
    );
    expect(stale.socket.close).toHaveBeenCalledOnce();

    const fresh = replacement.attach('editor');
    const legacy = replacement.attach('legacy', { roomId: data.roomId });
    for (const peer of [fresh, legacy]) {
      expect(JSON.parse(peer.socket.send.mock.calls[0]?.[0] as string)).toMatchObject({
        type: 'connect',
        hydrationType: 'wipe_all',
      });
    }
  } finally {
    original.room.close();
    replacement.room.close();
  }
});

it.each([2, 3])('keeps %i alternating editors connected during a drawing burst', async (count) => {
  vi.useFakeTimers();
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const actorIds = Array.from({ length: count }, (_, index) => `editor-${index}`);
  const editors = actorIds.map((id) => fixture.attach(id));
  const authors = Array.from({ length: 10 }, (_, index) => actorIds[index % count]);
  try {
    for (const [index] of authors.entries()) {
      editors[index % count]?.sendRecord(Math.floor(index / count) + 1, page(`edit-${index}`));
      await vi.advanceTimersByTimeAsync(8);
    }
    for (const { socket } of editors) {
      expect(socket.terminate).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(920);
    expect(fixture.recordUpdate.mock.calls.map(([, update]) => update.actorId)).toEqual(authors);
    expect(
      fixture.commitSnapshot.mock.calls.map(
        ([{ state }]) => snapshots.decodeBoardSnapshot(state).documentClock,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  } finally {
    fixture.room.close();
  }
});

it('closes only the socket that sends a message it cannot process', () => {
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const sender = fixture.attach('sender');
  const other = fixture.attach('other');
  try {
    const depth = 60_000;
    sender.sendText(`{"type":"ping","value":${'['.repeat(depth)}${']'.repeat(depth)}}`);
    expect(sender.socket.terminate).toHaveBeenCalled();
    expect(other.socket.terminate).not.toHaveBeenCalled();
    expect(fixture.room.closed).toBe(false);
  } finally {
    fixture.room.close();
  }
});

it('closes a socket that asks for the board twice', () => {
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const { socket, sendText } = fixture.attach('viewer');
  try {
    socket.send.mockClear();
    sendText('{"type":"connect"}');
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(socket.send).not.toHaveBeenCalled();
  } finally {
    fixture.room.close();
  }
});

it('saves an edit near the board limit and rejects a larger one for good', async () => {
  vi.useFakeTimers();
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const { socket, sendRecord, sendText } = fixture.attach('editor');
  try {
    const record = page('large');
    sendRecord(1, { ...record, meta: { text: 'x'.repeat(9 * 1024 * 1024) } });
    await vi.advanceTimersByTimeAsync(200);
    expect(socket.terminate).not.toHaveBeenCalled();
    expect(fixture.commitSnapshot).toHaveBeenCalledOnce();

    sendText(`{"value":"${'x'.repeat(12 * 1024 * 1024)}"}`);
    expect(socket.close).toHaveBeenCalledWith(4099, 'LIVE_STATE_TOO_LARGE');

    socket.readyState = socket.CLOSING;
    sendText('the rest of the rejected edit');
    expect(socket.terminate).not.toHaveBeenCalled();
  } finally {
    fixture.room.close();
  }
});

it('holds pushes in order when snapshot commits temporarily fall behind', async () => {
  vi.useFakeTimers();
  const fixture = setup(snapshots.emptyBoardSnapshot());
  const editors = [fixture.attach('first'), fixture.attach('second')];
  const gate = Promise.withResolvers<undefined>();
  fixture.commitSnapshot.mockImplementationOnce(async ({ expectedSequence }) => {
    await gate.promise;
    return expectedSequence + 1;
  });
  try {
    for (let index = 0; index < 12; index += 1) {
      editors[index % 2]?.sendRecord(Math.floor(index / 2) + 1, page(`queued-${index}`));
      await vi.advanceTimersByTimeAsync(8);
    }
    expect(fixture.commitSnapshot).toHaveBeenCalledTimes(1);
    for (const { socket } of editors) expect(socket.terminate).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.recordUpdate.mock.calls.map(([, update]) => update.actorId)).toEqual(
      Array.from({ length: 12 }, (_, index) => (index % 2 === 0 ? 'first' : 'second')),
    );
  } finally {
    gate.resolve(undefined);
    fixture.room.close();
  }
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
