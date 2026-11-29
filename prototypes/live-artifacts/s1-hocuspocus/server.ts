import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import fastifyWebsocket from '@fastify/websocket';
import { Hocuspocus } from '@hocuspocus/server';
import Fastify from 'fastify';
import { type WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { openDatabase, prepareDatabase, stateExtension } from './database.ts';

export const connectPath = '/api/v1/live/connect';
export const ticketPath = '/api/v1/live/tickets';
export const revokePath = '/api/v1/live/revoke';

export type AttachMethod = 'plugin' | 'raw';
export type TicketClaims = {
  documentName: string;
  actorId: string;
  permission: 'view' | 'edit';
};
type Ticket = TicketClaims & { expiresAt: number };
type SocketContext = { socket?: WebSocket; actorId?: string };

const identifier = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' };
const authenticationDenied = { reason: 'Invalid ticket' };

export async function createSpike({
  connectionString,
  attach = 'plugin',
  now = Date.now,
}: {
  connectionString: string;
  attach?: AttachMethod;
  now?: () => number;
}) {
  const db = openDatabase(connectionString);
  try {
    await prepareDatabase(db);
  } catch (error) {
    await db.destroy();
    throw error;
  }

  const app = Fastify();
  const tickets = new Map<string, Ticket>();
  const revoked = new Set<string>();
  const actorsBySocket = new Map<WebSocket, string>();
  const ticketExpiryMs = 60_000;
  const expirySweep = setInterval(() => {
    const time = now();
    for (const [token, ticket] of tickets) {
      if (ticket.expiresAt <= time) tickets.delete(token);
    }
  }, ticketExpiryMs).unref();

  const engine = new Hocuspocus<SocketContext>({
    extensions: [stateExtension(db)],
    debounce: 250,
    maxDebounce: 1_000,
    authenticationTimeout: 5_000,
    async onAuthenticate({ token, documentName, connectionConfig, context }) {
      const socket = context.socket;
      const ticket = tickets.get(token);
      if (
        !socket ||
        socket.readyState !== socket.OPEN ||
        actorsBySocket.has(socket) ||
        !ticket ||
        ticket.expiresAt <= now() ||
        ticket.documentName !== documentName ||
        revoked.has(ticket.actorId)
      ) {
        throw authenticationDenied;
      }
      tickets.delete(token);
      actorsBySocket.set(socket, ticket.actorId);
      connectionConfig.readOnly = ticket.permission === 'view';
      return { actorId: ticket.actorId };
    },
    async beforeHandleMessage({ context }) {
      if (context.actorId && revoked.has(context.actorId)) {
        throw { code: 4003, reason: 'Actor revoked' };
      }
    },
  });

  function forwardSocket(socket: WebSocket, raw: IncomingMessage) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(raw.headersDistinct)) {
      for (const item of value ?? []) headers.append(name, item);
    }
    const request = new Request(`http://localhost${raw.url}`, { headers });
    const connection = engine.handleConnection(socket, request, { socket });

    socket.on('message', (data, isBinary) => {
      if (!isBinary) {
        socket.close(1003, 'Binary protocol required');
        return;
      }
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data;
      connection.handleMessage(bytes);
    });
    socket.on('pong', () => connection.touch());
    socket.once('close', (code, reason) => {
      actorsBySocket.delete(socket);
      connection.handleClose({ code, reason: reason.toString() });
    });
  }

  async function closeWebsockets(server: WebSocketServer) {
    for (const socket of server.clients) socket.close(1012, 'Server restart');
    const deadline = setTimeout(() => {
      for (const socket of server.clients) socket.terminate();
    }, 1_000);
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    } finally {
      clearTimeout(deadline);
    }
  }

  if (attach === 'plugin') {
    await app.register(fastifyWebsocket, {
      options: { maxPayload: 1024 * 1024 },
      preClose() {
        return closeWebsockets(app.websocketServer);
      },
    });
    app.route({
      method: 'GET',
      url: connectPath,
      handler: (_request, reply) => reply.code(426).send(),
      wsHandler: (socket, request) => forwardSocket(socket, request.raw),
    });
  } else {
    const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (request.method !== 'GET' || request.url?.split('?', 1)[0] !== connectPath) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      server.handleUpgrade(request, socket, head, (websocket) => {
        websocket.on('error', () => websocket.terminate());
        forwardSocket(websocket, request);
      });
    };
    app.server.on('upgrade', upgrade);
    app.addHook('preClose', async () => {
      await closeWebsockets(server);
      app.server.off('upgrade', upgrade);
    });
    app.get(connectPath, (_request, reply) => reply.code(426).send());
  }

  app.get('/health', async () => ({ status: 'ok' }));
  // Loopback-only fixture. The production issuer derives these claims from Shelf authorization.
  app.post<{ Body: TicketClaims }>(
    ticketPath,
    {
      schema: {
        body: {
          type: 'object',
          required: ['documentName', 'actorId', 'permission'],
          properties: {
            documentName: identifier,
            actorId: identifier,
            permission: { type: 'string', enum: ['view', 'edit'] },
          },
        },
      },
    },
    async ({ body }, reply) => {
      if (revoked.has(body.actorId)) return reply.code(403).send();
      const token = randomBytes(32).toString('base64url');
      tickets.set(token, { ...body, expiresAt: now() + ticketExpiryMs });
      return reply.header('cache-control', 'no-store').send({ token, expiresIn: 60 });
    },
  );

  app.post<{ Body: { actorId: string } }>(
    revokePath,
    {
      schema: {
        body: {
          type: 'object',
          required: ['actorId'],
          properties: { actorId: identifier },
        },
      },
    },
    async ({ body: { actorId } }) => {
      revoked.add(actorId);
      for (const [token, ticket] of tickets) {
        if (ticket.actorId === actorId) tickets.delete(token);
      }
      for (const [socket, actor] of actorsBySocket) {
        if (actor === actorId) {
          // Disable edits immediately and tear down the transport even if the peer is unresponsive.
          socket.terminate();
        }
      }
      return { revoked: actorId };
    },
  );

  app.addHook('onClose', async () => {
    clearInterval(expirySweep);
    try {
      engine.flushPendingStores();
      const deadline = Date.now() + 5_000;
      while (engine.getDocumentsCount() > 0) {
        if (Date.now() >= deadline) throw new Error('Documents did not drain on shutdown');
        await sleep(10);
      }
    } finally {
      await db.destroy();
    }
  });
  return { app, engine };
}

export async function directEdit(
  engine: Hocuspocus<SocketContext>,
  documentName: string,
  key: string,
  value: string,
) {
  const peer = await engine.openDirectConnection(documentName, { actorId: 'agent' });
  try {
    await peer.transact((doc) => doc.getMap('content').set(key, value));
  } finally {
    await peer.disconnect();
  }
}

export async function snapshot(engine: Hocuspocus<SocketContext>, documentName: string) {
  const peer = await engine.openDirectConnection(documentName);
  try {
    const doc = peer.document;
    if (!doc) throw new Error('Direct connection has no document');
    return {
      update: Y.encodeStateAsUpdate(doc),
      json: doc.getMap('content').toJSON(),
    };
  } finally {
    await peer.disconnect({ unloadImmediately: false });
  }
}
