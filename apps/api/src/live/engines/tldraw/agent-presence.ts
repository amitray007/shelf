import './animation-frame.js';

import { atom } from '@tldraw/state';
import { Store } from '@tldraw/store';
import { TLSyncClient, type TLPersistentClientSocket } from '@tldraw/sync-core';
import {
  createUserId,
  InstancePresenceRecordType,
  type TLPageId,
  type TLRecord,
} from '@tldraw/tlschema';
import { WebSocket } from 'ws';

import { agentPeerHeaders } from '../agent-peer.js';
import { boardSchema } from './snapshot.js';

export interface BoardAgentCursor {
  move(position: { x: number; y: number; pageId: TLPageId }): void;
  close(): void;
}

export async function connectHeadlessBoardPeer(
  url: string,
  origin: string,
  proof: { artifactId: string; engine: 'tldraw'; ticket: string },
  actorId: string,
  displayName: string,
  status: string,
): Promise<BoardAgentCursor> {
  const socket = new WebSocket(url, { origin, headers: agentPeerHeaders });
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
      defaultName: 'Board agent',
      assets: {
        async upload() {
          throw new Error('Board presence peers cannot upload assets.');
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
  const presence = atom<TLRecord | null>('agent cursor', null);
  const presenceId = InstancePresenceRecordType.createId();
  const ready = Promise.withResolvers<undefined>();
  const client = new TLSyncClient({
    socket: transport,
    store,
    presence,
    presenceMode: atom('presence mode', 'full' as const),
    onLoad: () => ready.resolve(undefined),
    onSyncError: (reason) => ready.reject(new Error(reason)),
  });
  const fail = () => ready.reject(new Error('Board presence peer disconnected.'));
  socket.on('error', fail);
  socket.once('close', fail);
  const timeout = setTimeout(
    () => ready.reject(new Error('Board presence did not connect.')),
    1_000,
  );
  const close = () => {
    client.close();
    socket.terminate();
  };
  try {
    await ready.promise;
    return {
      move({ x, y, pageId }) {
        presence.set(
          InstancePresenceRecordType.create({
            id: presenceId,
            userId: createUserId(actorId),
            userName: displayName,
            currentPageId: pageId,
            cursor: { x, y, rotation: 0, type: 'default' },
            lastActivityTimestamp: Date.now(),
            chatMessage: status.slice(0, 256),
          }),
        );
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
