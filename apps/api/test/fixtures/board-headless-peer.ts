import { atom } from '@tldraw/state';
import { Store } from '@tldraw/store';
import { TLSyncClient, type TLPersistentClientSocket } from '@tldraw/sync-core';
import {
  createUserId,
  InstancePresenceRecordType,
  PageRecordType,
  type TLRecord,
} from '@tldraw/tlschema';
import { WebSocket } from 'ws';

import { boardSchema } from '../../src/live/engines/tldraw/snapshot.js';

export async function connectHeadlessBoardPeer(
  url: string,
  origin: string,
  proof: { artifactId: string; engine: 'tldraw'; ticket: string },
) {
  const socket = new WebSocket(url, { origin });
  const transport: TLPersistentClientSocket = {
    get connectionStatus() {
      return socket.readyState === WebSocket.OPEN ? 'online' : 'offline';
    },
    sendMessage(message) {
      socket.send(
        JSON.stringify(
          'type' in message && message.type === 'connect' ? { ...message, ...proof } : message,
        ),
      );
    },
    onReceiveMessage(handler) {
      const receive = (bytes: Buffer) => handler(JSON.parse(bytes.toString()) as object);
      socket.on('message', receive);
      return () => socket.off('message', receive);
    },
    onStatusChange(handler) {
      const online = () => handler({ status: 'online' });
      const offline = () => handler({ status: 'offline' });
      socket.on('open', online);
      socket.on('close', offline);
      return () => {
        socket.off('open', online);
        socket.off('close', offline);
      };
    },
    restart() {
      socket.close();
    },
    close() {
      socket.close();
    },
  };
  const store = new Store({
    schema: boardSchema,
    props: {
      defaultName: 'Agent fixture',
      assets: {
        async upload() {
          throw new Error('This fixture never uploads assets.');
        },
        resolve() {
          return null;
        },
        async remove() {},
      },
      users: { currentUser: atom('no user', null), resolve: () => atom('no user', null) },
      onMount() {},
    },
  });
  const presence = atom<TLRecord | null>(
    'agent cursor',
    InstancePresenceRecordType.create({
      id: InstancePresenceRecordType.createId(),
      userId: createUserId('agent'),
      userName: 'Agent',
      color: '#654321',
      currentPageId: PageRecordType.createId('page'),
      cursor: { x: 80, y: 100, rotation: 0, type: 'default' },
      lastActivityTimestamp: Date.now(),
      chatMessage: 'Trying the canvas cursor',
      meta: { kind: 'human' },
    }),
  );
  const ready = Promise.withResolvers<undefined>();
  const client = new TLSyncClient({
    socket: transport,
    store,
    presence,
    presenceMode: atom('presence mode', 'full' as const),
    onLoad: () => ready.resolve(undefined),
    onSyncError: (reason) => ready.reject(new Error(reason)),
  });
  const timeout = setTimeout(() => ready.reject(new Error('Agent sync did not connect.')), 3_000);
  try {
    await ready.promise;
    return client;
  } catch (error) {
    client.close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
