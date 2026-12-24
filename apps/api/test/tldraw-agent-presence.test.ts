import { once } from 'node:events';

import { PageRecordType } from '@tldraw/tlschema';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { connectHeadlessBoardPeer } from '../src/live/engines/tldraw/agent-presence.js';

afterEach(() => vi.unstubAllEnvs());

it('sends the agent cursor outside the test environment', async () => {
  // tldraw skips requestAnimationFrame when NODE_ENV is "test".
  vi.stubEnv('NODE_ENV', 'production');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const pushed = Promise.withResolvers<unknown>();
  server.on('connection', (socket) =>
    socket.on('message', (data: Buffer) => {
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      if (message.type === 'push') pushed.resolve(message.presence);
      if (message.type !== 'connect') return;
      const { connectRequestId, protocolVersion, schema } = message;
      socket.send(
        JSON.stringify({
          type: 'connect',
          hydrationType: 'wipe_all',
          connectRequestId,
          protocolVersion,
          schema,
          diff: {},
          serverClock: 0,
          isReadonly: false,
        }),
      );
    }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing listener.');
  const cursor = await connectHeadlessBoardPeer(
    `ws://127.0.0.1:${address.port}`,
    'https://shelf.test',
    { artifactId: 'art_0123456789abcdefghijkl', engine: 'tldraw', ticket: 'ticket' },
    'agent',
    'Agent',
    'Editing',
  );
  try {
    cursor.move({ x: 1, y: 2, pageId: PageRecordType.createId('page') });
    expect(JSON.stringify(await pushed.promise)).toContain('"userName":"Agent"');
  } finally {
    cursor.close();
    server.close();
  }
});
