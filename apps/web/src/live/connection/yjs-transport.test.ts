import assert from 'node:assert/strict';

import { MessageType } from '@hocuspocus/provider';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { expect, it, vi } from 'vitest';

import { connectLiveYjs, decodeOutgoingFrame, type YjsConnectionOptions } from './yjs.js';

function openTransport() {
  const sockets: TestSocket[] = [];
  class TestSocket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    readonly sent: Uint8Array[] = [];

    constructor() {
      super();
      sockets.push(this);
    }

    send(bytes: Uint8Array) {
      this.sent.push(bytes);
    }

    open() {
      this.readyState = TestSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    }

    close() {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
    }

    receive(type: MessageType, encode: (encoder: ReturnType<typeof createEncoder>) => void) {
      const encoder = createEncoder();
      writeVarString(encoder, 'artifact');
      writeVarUint(encoder, type);
      encode(encoder);
      const data = Uint8Array.from(toUint8Array(encoder)).buffer;
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    async sync() {
      this.open();
      await Promise.resolve();
      this.receive(MessageType.Auth, (encoder) => {
        writeVarUint(encoder, 2);
        writeVarString(encoder, 'read-write');
      });
      this.receive(MessageType.Sync, (encoder) => {
        writeVarUint(encoder, 1);
        writeVarUint8Array(encoder, Uint8Array.of(0, 0));
      });
    }
  }

  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestSocket);
  vi.stubGlobal('location', new URL('https://shelf.example/app'));
  vi.stubGlobal('fetch', async () => Response.json({ ticket: 'x'.repeat(43), epoch: 1 }));

  const onState = vi.fn<YjsConnectionOptions['onState']>();
  const onDocument = vi.fn<YjsConnectionOptions['onDocument']>();
  const stop = connectLiveYjs({
    artifactId: 'artifact',
    source: { kind: 'member' },
    edit: true,
    onState,
    onDocument,
  });
  return {
    sockets,
    onState,
    onDocument,
    stop,
    close() {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

const editFrames = (sent: readonly Uint8Array[]) =>
  sent.map(decodeOutgoingFrame).filter((type) => type === 'edit').length;

it('counts an edit queued during reconnect only once when the socket flushes it', async () => {
  const { sockets, onState, onDocument, close } = openTransport();
  try {
    await vi.advanceTimersByTimeAsync(0);
    const first = sockets[0];
    assert.ok(first);
    await first.sync();
    const provider = onDocument.mock.lastCall?.[0];
    assert.ok(provider);

    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const reconnecting = sockets[1];
    assert.ok(reconnecting);
    provider.document.getMap('doc').set('during-reconnect', true);
    await vi.advanceTimersByTimeAsync(100);
    expect(reconnecting.sent).toEqual([]);

    await reconnecting.sync();
    expect(editFrames(reconnecting.sent)).toBe(1);
    reconnecting.receive(MessageType.Stateless, (encoder) => writeVarString(encoder, 'saved: 1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      connection: 'connected',
      save: { editedThrough: null, persistedThrough: 1 },
    });
  } finally {
    close();
  }
});

it('sends rapid edits in one frame and reports them unsaved from the first change', async () => {
  const { sockets, onState, onDocument, stop, close } = openTransport();
  try {
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0];
    assert.ok(socket);
    await socket.sync();
    await vi.advanceTimersByTimeAsync(0);
    const map = onDocument.mock.lastCall?.[0].document.getMap('doc');
    assert.ok(map);

    for (let index = 0; index < 20; index += 1) map.set('value', index);
    await vi.advanceTimersByTimeAsync(0);
    expect(editFrames(socket.sent)).toBe(0);
    expect(onState.mock.lastCall?.[0].save.editedThrough).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(editFrames(socket.sent)).toBe(1);
    socket.receive(MessageType.Stateless, (encoder) => writeVarString(encoder, 'saved: 1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.lastCall?.[0].save).toEqual({ editedThrough: null, persistedThrough: 1 });

    map.set('value', 'saved but not the next change');
    await vi.advanceTimersByTimeAsync(100);
    map.set('value', 'buffered');
    socket.receive(MessageType.Stateless, (encoder) => writeVarString(encoder, 'saved: 2'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.lastCall?.[0].save).toEqual({ editedThrough: 3, persistedThrough: 2 });

    stop();
    expect(editFrames(socket.sent)).toBe(3);
  } finally {
    close();
  }
});
