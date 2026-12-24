import websocket from '@fastify/websocket';
import type { LiveAccessPolicy, LiveTicketClaims, LiveTicketService } from '@shelf/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';

import type { LiveEngine, LiveFirstMessage } from './engines.js';
import { isAgentPeer } from './engines/agent-peer.js';
import { type LiveRevocations, matchesRevocation } from './revocations.js';
import { watchStalledWrites } from './stalled-writes.js';
import { distinctLiveVisitor } from './visitor-limits.js';

const FIRST_FRAME_LIMIT = 4 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const RECHECK_TIMEOUT_MS = 4_000;
const RECHECK_INTERVAL_MS = 60_000 - RECHECK_TIMEOUT_MS;
const ROOM_LIMIT = 50;
const RESERVED_OWNER_SEATS = 2;
const VISITOR_SEAT_LIMIT = (ROOM_LIMIT - RESERVED_OWNER_SEATS) / 2;
const PRE_AUTH_VISITOR_SHARE = 4;

export interface LiveAdmissions {
  accepting: boolean;
}

interface GatewayOptions {
  admissions?: LiveAdmissions;
  drain?: () => Promise<void>;
  origin: string;
  preAuthConnectionLimit: number;
  engines: LiveEngine;
  tickets: LiveTicketService;
  policy: LiveAccessPolicy;
  revocations: LiveRevocations;
  now(): number;
}

interface Peer {
  claims?: LiveTicketClaims;
  recheck(): void;
  pause(): void;
  disconnect(): void;
}

function changeCount(counts: Map<string, number>, key: string, by: 1 | -1): void {
  const count = (counts.get(key) ?? 0) + by;
  if (count === 0) counts.delete(key);
  else counts.set(key, count);
}

export async function registerLiveGateway(
  app: FastifyInstance,
  options: GatewayOptions,
): Promise<void> {
  const peers = new Set<Peer>();
  let pending = 0;
  const pendingByVisitor = new Map<string, number>();
  const visitorPendingLimit = Math.ceil(options.preAuthConnectionLimit / PRE_AUTH_VISITOR_SHARE);
  const rooms = new Map<string, { total: number; guests: number; visitors: Map<string, number> }>();

  function rejectsConnection(request: FastifyRequest): boolean {
    if (options.admissions?.accepting === false) return true;
    // Shelf opens its own agent connections, so a flood of visitors must not block them.
    if (isAgentPeer(request.headers)) return false;
    const visitor = distinctLiveVisitor(request);
    return (
      pending >= options.preAuthConnectionLimit ||
      (visitor !== undefined && (pendingByVisitor.get(visitor) ?? 0) >= visitorPendingLimit)
    );
  }

  function holdPending(request: FastifyRequest): () => void {
    if (isAgentPeer(request.headers)) return () => undefined;
    const visitor = distinctLiveVisitor(request);
    pending += 1;
    if (visitor !== undefined) changeCount(pendingByVisitor, visitor, 1);
    return () => {
      pending -= 1;
      if (visitor !== undefined) changeCount(pendingByVisitor, visitor, -1);
    };
  }

  function takeSeat(
    claims: LiveTicketClaims,
    address: string | undefined,
  ): (() => void) | undefined {
    const id = claims.artifactId;
    const owner =
      claims.authority.kind === 'human-session' ||
      (claims.authority.kind === 'access-credential' && claims.permission === 'edit');
    const room = rooms.get(id) ?? { total: 0, guests: 0, visitors: new Map<string, number>() };
    const visitor = 'shareId' in claims.authority ? address : undefined;
    if (
      room.total >= ROOM_LIMIT ||
      (!owner && room.guests >= ROOM_LIMIT - RESERVED_OWNER_SEATS) ||
      (visitor !== undefined && (room.visitors.get(visitor) ?? 0) >= VISITOR_SEAT_LIMIT)
    ) {
      return undefined;
    }
    room.total += 1;
    if (!owner) room.guests += 1;
    if (visitor !== undefined) changeCount(room.visitors, visitor, 1);
    rooms.set(id, room);
    return () => {
      room.total -= 1;
      if (!owner) room.guests -= 1;
      if (visitor !== undefined) changeCount(room.visitors, visitor, -1);
      if (room.total === 0) rooms.delete(id);
    };
  }

  const unsubscribe = options.revocations.subscribe((event) => {
    if (event.kind === 'credential') {
      options.tickets.revoke((claims) => matchesRevocation(claims, event));
    }
    for (const peer of peers) {
      if (peer.claims === undefined || !matchesRevocation(peer.claims, event)) continue;
      if (event.kind === 'sessions-changed' || event.kind === 'artifacts-changed') peer.recheck();
      else peer.disconnect();
    }
  });

  async function preClose(): Promise<void> {
    if (options.admissions !== undefined) options.admissions.accepting = false;
    unsubscribe();
    for (const peer of peers) peer.pause();
    try {
      await options.drain?.();
    } finally {
      for (const peer of peers) peer.disconnect();
      await new Promise<void>((resolve, reject) => {
        app.websocketServer.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
    await options.drain?.();
  }

  await app.register(websocket, {
    options: { maxPayload: 1024 * 1024, perMessageDeflate: false },
    preClose,
  });

  function attach(socket: WebSocket, request: FastifyRequest): void {
    if (rejectsConnection(request)) {
      socket.terminate();
      return;
    }
    const releasePending = holdPending(request);
    const address = distinctLiveVisitor(request);
    const stopStallWatch = watchStalledWrites(request.raw.socket, disconnect);

    let preAuth = true;
    let firstReceived = false;
    let authorityVersion = 0;
    let releaseSeat: (() => void) | undefined;
    let expiryTimer: NodeJS.Timeout | undefined;
    let recheckTimer: NodeJS.Timeout | undefined;
    let recheckDeadline: NodeJS.Timeout | undefined;
    const abort = new AbortController();
    const peer: Peer = {
      disconnect,
      pause: () => socket.pause(),
      recheck() {
        authorityVersion += 1;
        void recheck();
      },
    };
    peers.add(peer);

    const authTimer = setTimeout(disconnect, AUTH_TIMEOUT_MS).unref();

    function finishPreAuth(): void {
      if (!preAuth) return;
      preAuth = false;
      releasePending();
      clearTimeout(authTimer);
      socket.off('message', receiveFirst);
    }

    function cleanup(): void {
      if (!peers.delete(peer)) return;
      abort.abort();
      stopStallWatch();
      finishPreAuth();
      clearTimeout(expiryTimer);
      clearInterval(recheckTimer);
      clearTimeout(recheckDeadline);
      releaseSeat?.();
    }

    function disconnect(): void {
      cleanup();
      socket.terminate();
    }

    function scheduleExpiry(expiresAt: number | undefined): void {
      clearTimeout(expiryTimer);
      if (expiresAt === undefined) return;
      const remaining = expiresAt - options.now();
      if (remaining <= 0) {
        disconnect();
        return;
      }
      expiryTimer = setTimeout(
        () => scheduleExpiry(expiresAt),
        Math.min(remaining, 2_147_483_647),
      ).unref();
    }

    async function authorizeCurrent(claims: LiveTicketClaims) {
      let version: number;
      let access: Awaited<ReturnType<LiveAccessPolicy['authorize']>>;
      do {
        version = authorityVersion;
        access = await options.policy.authorize(claims, claims.authority, abort.signal);
      } while (version !== authorityVersion && !abort.signal.aborted);
      return access;
    }

    async function recheck(): Promise<void> {
      const claims = peer.claims;
      if (claims === undefined || preAuth || abort.signal.aborted || recheckDeadline !== undefined)
        return;
      recheckDeadline = setTimeout(disconnect, RECHECK_TIMEOUT_MS).unref();
      try {
        const access = await authorizeCurrent(claims);
        if (access?.epoch !== claims.epoch) disconnect();
        else if (!abort.signal.aborted) scheduleExpiry(access.expiresAt);
      } catch {
        disconnect();
      } finally {
        clearTimeout(recheckDeadline);
        recheckDeadline = undefined;
      }
    }

    async function authorize(firstMessage: LiveFirstMessage): Promise<void> {
      const opening = options.engines.open(firstMessage);
      const claims = opening === undefined ? undefined : options.tickets.consume(opening.proof);
      if (opening === undefined || claims === undefined) {
        disconnect();
        return;
      }
      // Subscribe before awaiting authority so in-process revocation also cancels an admission in flight.
      peer.claims = claims;
      const access = await authorizeCurrent(claims);
      if (abort.signal.aborted) return;
      if (options.admissions?.accepting === false || access?.epoch !== claims.epoch) {
        disconnect();
        return;
      }
      releaseSeat = takeSeat(claims, address);
      if (releaseSeat === undefined) {
        disconnect();
        return;
      }
      finishPreAuth();
      recheckTimer = setInterval(() => void recheck(), RECHECK_INTERVAL_MS).unref();
      scheduleExpiry(access.expiresAt);
      if (!abort.signal.aborted) await opening.handler(socket, claims, abort.signal, firstMessage);
    }

    function receiveFirst(data: RawData, binary: boolean): void {
      const size = Array.isArray(data)
        ? data.reduce((bytes, chunk) => bytes + chunk.byteLength, 0)
        : data.byteLength;
      if (firstReceived || size > FIRST_FRAME_LIMIT) {
        disconnect();
        return;
      }
      firstReceived = true;
      void authorize({ data, binary }).catch(disconnect);
    }

    socket.on('message', receiveFirst);
    socket.once('close', cleanup);
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (
        error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' &&
        !preAuth &&
        peer.claims?.engine === 'yjs' &&
        peer.claims.authority.kind === 'human-session'
      ) {
        // ws has sent a 1009 close frame. Let the editor receive it before the socket closes.
        cleanup();
      } else disconnect();
    });
  }

  app.route({
    method: 'GET',
    url: '/api/v1/live/connect',
    schema: { hide: true },
    onRequest(request, reply, done) {
      if (!request.ws) {
        done();
        return;
      }
      if (request.headers.origin !== options.origin) {
        void reply.code(403).send();
        return;
      }
      if (rejectsConnection(request)) {
        void reply.code(503).send();
        return;
      }
      done();
    },
    handler: (_request, reply) => reply.code(426).send(),
    wsHandler: attach,
  });
}
