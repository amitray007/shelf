import { MessageType } from '@hocuspocus/provider';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { connectLiveYjs, decodeOutgoingFrame, mintYjsTicket } from './yjs.js';

type Listener = (event: { state: boolean; payload: string }) => void;
interface Close {
  event: { code: number };
}

const mocks = vi.hoisted(() => {
  const socketInstances: FakeSocket[] = [];
  const providerInstances: FakeProvider[] = [];

  class FakeSocket {
    readonly options: { url: string; onClose(event: Close): void };
    readonly webSocket = { readyState: 1 };

    constructor(options: FakeSocket['options']) {
      this.options = options;
      socketInstances.push(this);
    }

    connect = vi.fn(async () => {});
    destroy = vi.fn();
    readonly sent: Uint8Array[] = [];

    send(bytes: Uint8Array) {
      this.sent.push(bytes);
    }

    close(code: number) {
      this.options.onClose({ event: { code } });
    }
  }

  class FakeProvider {
    private readonly listeners = new Map<string, Listener>();
    readonly awareness = { getStates: () => new Map(), setLocalState: vi.fn() };
    readonly document;

    readonly options: { document: { destroy(): void }; websocketProvider: FakeSocket };

    constructor(options: FakeProvider['options']) {
      this.options = options;
      this.document = options.document;
      providerInstances.push(this);
    }

    setConfiguration(options: Partial<FakeProvider['options']>) {
      Object.assign(this.options, options);
    }

    on(event: string, listener: Listener) {
      this.listeners.set(event, listener);
    }

    off(event: string) {
      this.listeners.delete(event);
    }

    emit(event: string, payload = '') {
      this.listeners.get(event)?.({ state: true, payload });
    }

    attach = vi.fn();
    detach = vi.fn();
    onClose = vi.fn();
    flushPendingUpdates = vi.fn();
    destroy = vi.fn();
  }

  return { sockets: socketInstances, providers: providerInstances, FakeSocket, FakeProvider };
});

const { sockets, providers } = mocks;

vi.mock('@hocuspocus/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@hocuspocus/provider')>()),
  HocuspocusProvider: mocks.FakeProvider,
  HocuspocusProviderWebsocket: mocks.FakeSocket,
}));

const ticket = 'x'.repeat(43);
const member = { kind: 'member' } as const;

function response(epoch = 1) {
  return Response.json({ ticket, epoch });
}

function limit(seconds?: string) {
  return new Response(null, {
    status: 429,
    ...(seconds === undefined ? {} : { headers: { 'Retry-After': seconds } }),
  });
}

function frame(type: MessageType, step?: number, update?: number[]) {
  const encoder = createEncoder();
  writeVarString(encoder, 'artifact');
  writeVarUint(encoder, type);
  if (step !== undefined) writeVarUint(encoder, step);
  if (update !== undefined) writeVarUint8Array(encoder, Uint8Array.from(update));
  return toUint8Array(encoder);
}

function setup() {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.stubGlobal('location', new URL('https://shelf.example/app'));
  const fetch = vi.fn<() => Promise<Response>>().mockImplementation(async () => response());
  vi.stubGlobal('fetch', fetch);
  const onState = vi.fn();
  const onDocument = vi.fn();
  return {
    fetch,
    onState,
    onDocument,
    connect: (edit = true) =>
      connectLiveYjs({
        source: edit ? member : { kind: 'public', selector: 'share' },
        artifactId: 'artifact',
        edit,
        onDocument,
        onState,
      }),
  };
}

afterEach(() => {
  sockets.length = 0;
  providers.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mintYjsTicket', () => {
  it('downgrades a forbidden edit ticket to view', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(response(7));
    vi.stubGlobal('fetch', fetch);
    expect(await mintYjsTicket(member, 'artifact', true, new AbortController().signal)).toEqual({
      ticket,
      editable: false,
      epoch: 7,
      saveIds: false,
    });
    expect(
      fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).permission),
    ).toEqual(['edit', 'view']);
  });

  it('honors Retry-After seconds and defaults to a minute', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(limit('12')).mockResolvedValueOnce(limit()),
    );
    const mint = () => mintYjsTicket(member, 'artifact', true, new AbortController().signal);
    expect(await mint()).toEqual({ retryAfter: 12_000 });
    expect(await mint()).toEqual({ retryAfter: 60_000 });
  });
});

describe('decodeOutgoingFrame', () => {
  it('distinguishes edits, sync handshakes, and awareness', () => {
    expect(decodeOutgoingFrame(frame(MessageType.Sync, 2, [4]))).toBe('edit');
    expect(decodeOutgoingFrame(frame(MessageType.Sync, 1, [0, 0]))).toBe('empty');
    expect(decodeOutgoingFrame(frame(MessageType.Sync, 2, [0, 0]))).toBe('empty');
    expect(decodeOutgoingFrame(frame(MessageType.Sync, 1, [1, 2]))).toBe('handshake');
    expect(decodeOutgoingFrame(frame(MessageType.Sync, 0))).toBe('other');
    expect(decodeOutgoingFrame(frame(MessageType.Awareness))).toBe('awareness');
    // A keepalive reply has no document address.
    expect(decodeOutgoingFrame(Uint8Array.of(MessageType.Pong))).toBe('other');
    expect(decodeOutgoingFrame(Uint8Array.of(255))).toBe('invalid');
  });
});

describe('connectLiveYjs', () => {
  it('reconnects with the local document if the final save acknowledgement stalls', async () => {
    const { connect, fetch, onState } = setup();
    const stop = connect();
    try {
      await vi.advanceTimersByTimeAsync(0);
      providers[0]?.emit('synced');
      sockets[0]?.send(frame(MessageType.Sync, 2, [4]));
      await vi.advanceTimersByTimeAsync(0);
      expect(onState).toHaveBeenLastCalledWith(
        expect.objectContaining({
          connection: 'connected',
          save: { editedThrough: 1, persistedThrough: null },
        }),
      );

      await vi.advanceTimersByTimeAsync(15_000);
      expect(onState).toHaveBeenLastCalledWith(
        expect.objectContaining({ connection: 'offline', lostEdits: true }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(providers).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it('backs off and caps consecutive 4001 closes even after sync', async () => {
    const { connect, fetch, onDocument } = setup();
    const stop = connect();
    for (const [index, wait] of [1250, 2250, 4250, 8250, 15_250].entries()) {
      await vi.advanceTimersByTimeAsync(0);
      providers.at(-1)?.emit('synced');
      sockets.at(-1)?.close(4001);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetch).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(index + 2);
    }
    providers.at(-1)?.emit('synced');
    sockets.at(-1)?.close(4001);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(onDocument).toHaveBeenCalledWith(expect.anything(), true, true);
    stop();
  });

  it('leaves the network backoff unchanged after Retry-After', async () => {
    const { connect, fetch } = setup();
    fetch.mockResolvedValueOnce(limit('2')).mockRejectedValueOnce(new Error('offline'));
    const stop = connect();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    stop();
  });

  it('reuses the edit document only within an epoch and clears the lost edit warning after resync', async () => {
    const { connect, fetch, onState, onDocument } = setup();
    const stop = connect();
    await vi.advanceTimersByTimeAsync(0);
    const original = providers[0];
    original?.emit('synced');
    sockets[0]?.send(frame(MessageType.Sync, 2, [4]));
    sockets[0]?.close(1012);
    await vi.advanceTimersByTimeAsync(499);
    expect(onState).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connection: 'offline',
        lostEdits: true,
        save: { editedThrough: 1, persistedThrough: null },
      }),
    );
    await vi.advanceTimersByTimeAsync(1);
    sockets[1]?.send(frame(MessageType.Sync, 1, [1, 2]));
    original?.emit('synced');
    await vi.advanceTimersByTimeAsync(0);
    expect(onDocument).toHaveBeenLastCalledWith(original, false, true);
    expect(onState).toHaveBeenLastCalledWith(
      expect.objectContaining({
        lostEdits: true,
        save: { editedThrough: 1, persistedThrough: null },
      }),
    );
    original?.emit('stateless', 'saved: 8');
    await vi.advanceTimersByTimeAsync(0);
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ lostEdits: false }));
    sockets[1]?.send(frame(MessageType.Sync, 2, [4]));
    sockets[1]?.close(1012);
    await vi.advanceTimersByTimeAsync(499);
    fetch.mockResolvedValueOnce(response(2));
    await vi.advanceTimersByTimeAsync(1);
    providers[1]?.emit('synced');
    await vi.advanceTimersByTimeAsync(0);
    expect(onDocument).toHaveBeenLastCalledWith(providers[1], true, true);
    const discarded = {
      lostEdits: false,
      editNotice: expect.stringContaining('were not saved'),
      save: expect.objectContaining({ editedThrough: null }),
    };
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining(discarded));
    // The acknowledged reply to a sync holds no new edit.
    sockets[2]?.send(frame(MessageType.Sync, 1, [1, 2]));
    providers[1]?.emit('stateless', 'saved: 9');
    providers[1]?.emit('awarenessUpdate');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining(discarded));
    expect(original?.destroy).toHaveBeenCalled();
    stop();
  });

  it('does not send visitor awareness, local updates, or credentials in the URL', async () => {
    const { connect } = setup();
    const stop = connect(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(providers[0]?.awareness.setLocalState).toHaveBeenCalledWith(null);
    const socket = sockets[0];
    expect(socket?.options.url).toBe('wss://shelf.example/api/v1/live/connect');
    const sync = frame(MessageType.Sync, 0);
    socket?.send(frame(MessageType.Awareness));
    socket?.send(frame(MessageType.Sync, 2, [4]));
    socket?.send(frame(MessageType.Sync, 1, [1, 2]));
    socket?.send(sync);
    expect(socket?.sent).toEqual([sync]);
    stop();
  });
});
