import type { WebSocket } from 'ws';

// Room for one full 10 MiB state, plus the updates that queue behind it on a slow link.
const MAX_BUFFERED_BYTES = 24 * 1024 * 1024;

export function boundedTransport(socket: WebSocket) {
  return {
    get readyState() {
      return socket.readyState;
    },
    send(data: string | Uint8Array): void {
      socket.send(data);
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) socket.terminate();
    },
    close: socket.close.bind(socket),
  };
}
