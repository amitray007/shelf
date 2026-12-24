import type { Socket } from 'node:net';
import { finished } from 'node:stream';
import type { FastifyReply } from 'fastify';

const STALL_MS = 60_000;

interface WriteHandle {
  bytesWritten: number;
  writeQueueSize: number;
}

/** Calls onStall when a socket has unsent data and its peer accepts none of it for a full interval. */
export function watchStalledWrites(socket: Socket, onStall: () => void): () => void {
  let delivered: number | undefined;
  const timer = setInterval(() => {
    // Only the handle shows progress inside one large write. Node uses it for its own socket timeout.
    const handle = (socket as { _handle?: WriteHandle | null })._handle;
    if (!handle || socket.writableLength === 0) {
      delivered = undefined;
      return;
    }
    const current = handle.bytesWritten - handle.writeQueueSize;
    if (current === delivered) onStall();
    delivered = current;
  }, STALL_MS).unref();
  return () => clearInterval(timer);
}

export function destroyStalledResponse(reply: FastifyReply): void {
  const stop = watchStalledWrites(reply.request.raw.socket, () => reply.raw.destroy());
  finished(reply.raw, stop);
}
