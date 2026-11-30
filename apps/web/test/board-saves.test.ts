import { TLSyncClient, type TLPersistentClientSocket } from '@tldraw/sync-core';
import {
  atom,
  createTLStore,
  DocumentRecordType,
  PageRecordType,
  TLDOCUMENT_ID,
  type IndexKey,
  type TLRecord,
} from 'tldraw';
import { afterEach, expect, it, vi } from 'vitest';

import { trackBoardSaves } from '../src/live/connection/board.js';

type Incoming = Parameters<ReturnType<typeof trackBoardSaves>['receive']>[0];
type Outgoing =
  | { type: 'connect'; connectRequestId: string; protocolVersion: number }
  | { type: 'push'; clientClock: number; diff?: Extract<Incoming, { type: 'connect' }>['diff'] }
  | { type: 'ping' };
let clock = Date.now();
type Socket = TLPersistentClientSocket<Outgoing, Incoming>;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function board() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(clock);
  vi.stubGlobal('__FORCE_RAF_IN_TESTS__', true);
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  function flushFrames() {
    vi.setSystemTime((clock += 100));
    for (const [id, onFrame] of Array.from(frames)) {
      if (frames.delete(id)) onFrame(performance.now());
    }
  }

  const change = vi.fn();
  const tracker = trackBoardSaves(change);
  const store = createTLStore();
  const document = DocumentRecordType.create({ id: TLDOCUMENT_ID });
  const page = PageRecordType.create({ name: 'Draft', index: 'a1' as IndexKey });
  const spare = PageRecordType.create({ name: 'Spare', index: 'a2' as IndexKey });
  const sent: Outgoing[] = [];
  const messages = new Set<(frame: Incoming) => void>();
  const statuses = new Set<Parameters<Socket['onStatusChange']>[0]>();
  const socket: Socket = {
    connectionStatus: 'offline',
    sendMessage(message) {
      sent.push(message);
      if (message.type === 'push' && message.diff) tracker.sent(message.clientClock, message.diff);
    },
    onReceiveMessage(handler) {
      messages.add(handler);
      return () => void messages.delete(handler);
    },
    onStatusChange(handler) {
      statuses.add(handler);
      return () => void statuses.delete(handler);
    },
    restart: () => setStatus('offline'),
    close() {},
  };
  function setStatus(status: 'online' | 'offline') {
    socket.connectionStatus = status;
    if (status === 'offline') tracker.disconnected();
    for (const handler of statuses) handler({ status });
  }
  function receive(frame: Incoming) {
    if (frame.type !== 'connect') tracker.receive(frame);
    for (const handler of messages) handler(frame);
    if (frame.type === 'connect') tracker.receive(frame);
  }
  function reconnect(
    diff: Extract<Incoming, { type: 'connect' }>['diff'],
    serverClock: number,
    hydrationType: 'wipe_all' | 'wipe_presence' = 'wipe_presence',
  ) {
    setStatus('online');
    const request = sent.at(-1);
    if (request?.type !== 'connect') throw new Error('Expected SDK connect request.');
    receive({
      type: 'connect',
      connectRequestId: request.connectRequestId,
      hydrationType,
      diff,
      serverClock,
      schema: store.schema.serialize(),
      protocolVersion: request.protocolVersion,
      isReadonly: false,
    });
  }
  function saved(sequence: number, documentClock: number, roomId?: string) {
    receive({
      type: 'custom',
      data: roomId
        ? { type: 'board-room', sequence, documentClock, roomId }
        : { type: 'saved', sequence, documentClock },
    });
  }
  const stop = tracker.observe(store);
  const client = new TLSyncClient({
    socket,
    store,
    onLoad() {},
    onSyncError(reason) {
      throw new Error(reason);
    },
    onCustomMessageReceived: tracker.saved,
    presence: atom<TLRecord | null>('no presence', null),
  });

  reconnect(
    { [document.id]: ['put', document], [page.id]: ['put', page], [spare.id]: ['put', spare] },
    0,
    'wipe_all',
  );
  saved(0, 0, 'room');
  saved(0, 0);
  store.put([{ ...page, name: 'Renamed' }]);
  flushFrames();
  flushFrames();
  expect(sent.at(-1)).toMatchObject({
    type: 'push',
    diff: { [page.id]: ['patch', { name: ['put', 'Renamed'] }] },
  });
  setStatus('offline');

  return {
    page,
    store,
    change,
    sent,
    reconnect,
    saved,
    receive,
    flushFrames,
    close() {
      stop();
      client.close();
      flushFrames();
    },
  };
}

it('keeps a reconnect edit unsaved through the delayed SDK replay and push acknowledgement', () => {
  const { change, sent, reconnect, saved, receive, flushFrames, close } = board();
  try {
    reconnect({}, 0);
    saved(0, 0, 'room');
    expect(sent.at(-1)?.type).toBe('connect');
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        save: { editedThrough: 1, persistedThrough: 0 },
      }),
    );

    flushFrames();
    const replay = sent.at(-1);
    if (replay?.type !== 'push') throw new Error('Expected SDK replay push.');
    receive({
      type: 'data',
      data: [
        { type: 'push_result', clientClock: replay.clientClock, serverClock: 1, action: 'commit' },
      ],
    });
    flushFrames();
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        save: { editedThrough: 1, persistedThrough: 0 },
      }),
    );
    saved(1, 1);
    expect(change).toHaveBeenLastCalledWith({
      save: { editedThrough: null, persistedThrough: 1 },
      lostEdits: false,
    });
  } finally {
    close();
  }
});

it('reports a rename the SDK dropped because another editor deleted the page', () => {
  const { page, store, change, sent, reconnect, saved, flushFrames, close } = board();
  try {
    reconnect({ [page.id]: ['remove'] }, 1);
    saved(1, 1, 'room');
    flushFrames();
    expect(sent.at(-1)?.type).toBe('connect');
    expect(store.get(page.id)).toBeUndefined();
    expect(change).toHaveBeenLastCalledWith({
      save: { editedThrough: null, persistedThrough: 1 },
      lostEdits: true,
    });
  } finally {
    close();
  }
});

it('waits for durability when the SDK replays nothing because the rename already reached the server', () => {
  const { page, store, change, sent, reconnect, saved, flushFrames, close } = board();
  try {
    reconnect({ [page.id]: ['put', { ...page, name: 'Renamed' }] }, 1);
    saved(0, 0, 'room');
    flushFrames();
    expect(sent.at(-1)?.type).toBe('connect');
    expect(store.get(page.id)?.name).toBe('Renamed');
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        save: { editedThrough: 1, persistedThrough: 0 },
      }),
    );
    saved(1, 1);
    expect(change).toHaveBeenLastCalledWith({
      save: { editedThrough: null, persistedThrough: 1 },
      lostEdits: false,
    });
  } finally {
    close();
  }
});
