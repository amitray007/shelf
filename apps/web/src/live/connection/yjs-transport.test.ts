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

it('sends a keepalive reply, which has no document address', () => {
  expect(decodeOutgoingFrame(Uint8Array.of(MessageType.Pong))).toBe('other');
});

it('counts an edit queued during reconnect only once when the socket flushes it', async () => {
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
    expect(reconnecting.sent).toEqual([]);

    await reconnecting.sync();
    expect(
      reconnecting.sent.map(decodeOutgoingFrame).filter((type) => type === 'edit'),
    ).toHaveLength(1);
    reconnecting.receive(MessageType.Stateless, (encoder) => writeVarString(encoder, 'saved: 1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.lastCall?.[0]).toMatchObject({
      connection: 'connected',
      save: { editedThrough: null, persistedThrough: 1 },
    });
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
