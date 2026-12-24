import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, expect, it, vi } from 'vitest';

import { watchStalledWrites } from '../src/live/stalled-writes.js';

afterEach(() => vi.useRealTimers());

it('reports a peer that stops reading, but not a slow peer that keeps reading', async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing listener.');
  const accepted = once(server, 'connection') as Promise<[Socket]>;
  const client = connect(address.port, '127.0.0.1').pause();
  const [socket] = await accepted;
  socket.on('error', () => undefined);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const onStall = vi.fn();
  const stop = watchStalledWrites(socket, onStall);
  let received = 0;
  let target = 0;
  client.on('data', (chunk: Buffer) => {
    received += chunk.byteLength;
    if (received >= target) {
      client.pause();
      client.emit('target');
    }
  });
  client.pause();
  try {
    socket.write(Buffer.alloc(64 * 1024 * 1024));
    for (let interval = 1; interval <= 4; interval += 1) {
      target = interval * 10 * 1024 * 1024;
      const reached = once(client, 'target');
      client.resume();
      await reached;
      vi.advanceTimersByTime(60_000);
    }
    expect(socket.writableLength).toBeGreaterThan(0);
    expect(onStall).not.toHaveBeenCalled();

    await delay(100);
    vi.advanceTimersByTime(120_000);
    expect(onStall).toHaveBeenCalled();
  } finally {
    stop();
    client.destroy();
    socket.destroy();
    server.close();
  }
});
