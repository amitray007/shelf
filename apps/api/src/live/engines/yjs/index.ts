import { type Connection, type Document, Hocuspocus, MessageType } from '@hocuspocus/server';
import { LIVE_YJS_UPDATE_REJECTED } from '@shelf/contracts';
import type {
  LiveEpoch,
  LiveGroupingService,
  LiveRepositories,
  LiveTicketClaims,
} from '@shelf/core';
import type { WebSocket } from 'ws';

import type { LiveAgentPacing } from '../../../server-config.js';
import type { LiveEngine, LiveFirstMessage } from '../../engines.js';
import { committedSlotNames } from '../../snapshot.js';
import { createFrameBudget } from '../frame-budget.js';
import { boundedTransport } from '../transport.js';
import { type AgentPeer, createYjsAgentRunner } from './agent.js';
import {
  compactYjsState,
  commitYjsUpdate,
  DEFAULT_COMMIT_TIMEOUT_MS,
  isYjsValidationError,
  type JournalOptions,
  loadRoom,
  withYjsRoom,
  type YjsRoom,
  YjsUpdateRejectedError,
} from './journal.js';
import { type PresencePeer, stampYjsAwareness } from './presence.js';
import { YJS_EPOCH_CHANGED_CLOSE_CODE } from './provider.js';
import {
  decodeYjsTicket,
  frameBytes,
  isEmptyYjsUpdate,
  isYjsPong,
  isYjsSyncRequest,
  readFrame,
  readYjsUpdate,
  YJS_PING,
} from './wire.js';

export type { YjsAgentSessionInput } from './agent.js';
export type { LiveUpdateSink } from './journal.js';

interface Context extends PresencePeer {
  socket: WebSocket;
  signal: AbortSignal;
  address: string;
  budget: ReturnType<typeof createFrameBudget>;
  invalidated: AbortController;
  syncRequested: boolean;
  ready: { connected: boolean };
  saved?: { sequence: number; saveId: number | undefined } | undefined;
}

function activeConnection({ context }: Connection<Context>, epoch: number): boolean {
  return context.ready.connected && !context.signal.aborted && context.claims.epoch === epoch;
}

function visitor({ context }: Connection<Context>): boolean {
  return 'shareId' in context.claims.authority;
}

// The browser provider drops a connection after 30 seconds without a message.
const KEEPALIVE_MS = 15_000;
const SOCKET_REQUEST = new Request('http://localhost/api/v1/live/connect');
const rejected = { code: 4403, reason: 'Live document access or update rejected' };
const incomingTypes = new Set([
  MessageType.Sync,
  MessageType.SyncReply,
  MessageType.Awareness,
  MessageType.QueryAwareness,
  MessageType.CLOSE,
]);

export interface YjsEngineOptions extends JournalOptions {
  pacing?: LiveAgentPacing;
  lastEditorDisconnected?: LiveGroupingService['lastEditorDisconnected'];
  actorName?(claims: LiveTicketClaims): string;
}

export type YjsEngine = ReturnType<typeof createYjsEngine>;

export function createYjsEngine(options: YjsEngineOptions) {
  const rooms = new WeakMap<Document, YjsRoom>();
  const editors = new WeakMap<Document, Set<Context>>();
  const sockets = new Map<WebSocket, Context>();
  const agents = new Map<string, AgentPeer>();
  const pending = new Set<Promise<unknown>>();
  const unloading = new Map<string, PromiseWithResolvers<undefined>>();

  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    const finished = () => pending.delete(work);
    void work.finally(finished).catch(() => undefined);
    return work;
  }

  function disconnect(context: Context): void {
    context.invalidated.abort();
    context.socket.terminate();
  }

  const journal = {
    ...options,
    track,
    invalidate(room: YjsRoom) {
      unloading.set(room.artifactId, Promise.withResolvers<undefined>());
      for (const context of sockets.values()) {
        if (context.claims.artifactId === room.artifactId) disconnect(context);
      }
    },
  };

  function currentRoom(document: Document, context: Context): YjsRoom {
    const room = rooms.get(document);
    if (
      context.signal.aborted ||
      room?.epoch !== context.claims.epoch ||
      unloading.has(room.artifactId)
    )
      throw rejected;
    return room;
  }

  const hocuspocus = new Hocuspocus<Context>({
    maxPendingDocuments: 1,
    flushDelay: false,
    async onAuthenticate({ context, documentName }) {
      try {
        if (documentName !== context.claims.artifactId) throw rejected;
        await unloading.get(documentName)?.promise;
        const settings = await track(options.repositories.getSettings(documentName));
        if (
          settings?.epoch !== context.claims.epoch ||
          context.signal.aborted ||
          (settings.editMode === 'locked' &&
            context.claims.permission === 'edit' &&
            context.claims.authority.kind === 'human-session')
        )
          throw rejected;
        const document = hocuspocus.documents.get(documentName);
        if (document !== undefined && rooms.get(document)?.epoch !== context.claims.epoch)
          throw rejected;
      } catch {
        disconnect(context);
        throw rejected;
      }
    },
    async onConnect({ context, connectionConfig }) {
      connectionConfig.readOnly =
        context.claims.permission !== 'edit' || !('actorId' in context.claims.authority);
    },
    async onLoadDocument({ document, context }) {
      try {
        const room = await track(loadRoom(document, context.claims.artifactId, options));
        if (room.epoch !== context.claims.epoch) throw rejected;
        rooms.set(document, room);
      } catch {
        disconnect(context);
        throw rejected;
      }
    },
    async connected({ context, connection }) {
      try {
        currentRoom(connection.document, context);
        context.ready.connected = true;
        if (context.claims.permission === 'edit' && context.agent === undefined) {
          const active = editors.get(connection.document) ?? new Set<Context>();
          active.add(context);
          editors.set(connection.document, active);
        }
      } catch {
        disconnect(context);
      }
    },
    async beforeHandleAwareness(payload) {
      const context = payload.context;
      const room = context === undefined ? undefined : currentRoom(payload.document, context);
      stampYjsAwareness(payload, room?.awarenessOwners);
    },
    async onDisconnect({ context, document }) {
      if (context.awarenessId !== undefined)
        rooms.get(document)?.awarenessOwners.delete(context.awarenessId);
      const active = editors.get(document);
      const room = rooms.get(document);
      if (room === undefined || !active?.delete(context) || active.size !== 0) return;
      await track(
        withYjsRoom(room, async () => active.size === 0).then((last) =>
          last ? options.lastEditorDisconnected?.(room) : undefined,
        ),
      ).catch(options.reportError ?? (() => undefined));
    },
    async beforeUnloadDocument({ document }) {
      await rooms.get(document)?.queue;
    },
    async afterUnloadDocument({ documentName }) {
      unloading.get(documentName)?.resolve(undefined);
      unloading.delete(documentName);
    },
    async beforeHandleMessage({ context, document, update: frame }) {
      let write: AgentPeer['write'];
      try {
        const room = currentRoom(document, context);
        const message = readYjsUpdate(frame);
        const authority = context.claims.authority;
        if (
          message === undefined ||
          context.claims.permission !== 'edit' ||
          !('actorId' in authority)
        )
          return;
        const { update, handshake, saveId } = message;
        write = context.agent?.write;
        if (context.agent !== undefined) {
          if (handshake && isEmptyYjsUpdate(update)) return;
          if (write === undefined || handshake || !isEmptyYjsUpdate(update) || saveId !== undefined)
            throw rejected;
        }
        const sequence = await track(
          withYjsRoom(room, () =>
            commitYjsUpdate(room, authority, update, journal, context.signal, write),
          ),
        );
        // A conflicted agent write must never reach the normal Hocuspocus apply path.
        if (write !== undefined && sequence === undefined) throw rejected;
        if (sequence !== undefined) context.saved = { sequence, saveId };
      } catch (error) {
        write?.done.reject(error);
        if (
          context.claims.authority.kind === 'human-session' &&
          (error instanceof YjsUpdateRejectedError || isYjsValidationError(error))
        ) {
          context.invalidated.abort();
          // A WebSocket close frame has at most 123 bytes for its reason.
          const reason = Buffer.from(error.message).subarray(0, 120).toString('utf8');
          context.socket.close(LIVE_YJS_UPDATE_REJECTED, reason);
        } else disconnect(context);
        throw rejected;
      }
    },
    async afterHandleMessage({ context, connection, update }) {
      context.budget.release(update.byteLength);
      if (context.saved !== undefined) {
        const { sequence, saveId } = context.saved;
        context.saved = undefined;
        connection.sendStateless(
          saveId === undefined ? `saved: ${sequence}` : `saved: ${sequence}/${saveId}`,
        );
      }
    },
  });

  function attachMessage(
    context: Context,
    message: LiveFirstMessage,
    connection: ReturnType<typeof hocuspocus.handleConnection>,
  ): void {
    try {
      const bytes = frameBytes(message);
      if (!message.binary || !context.budget.accept(bytes.byteLength)) throw rejected;
      if (isYjsPong(bytes)) {
        context.budget.release(bytes.byteLength);
        connection.touch();
        return;
      }
      const { address, type } = readFrame(bytes);
      if (address !== context.address || !incomingTypes.has(type)) throw rejected;
      if (isYjsSyncRequest(bytes)) {
        // The provider asks once per socket. Each request can send the whole document.
        if (context.syncRequested) throw rejected;
        context.syncRequested = true;
      }
      connection.handleMessage(bytes);
    } catch {
      disconnect(context);
    }
  }

  function register(registry: LiveEngine): void {
    registry.register(
      'yjs',
      (socket, claims, signal, first) => {
        const proof = decodeYjsTicket(first);
        if (proof === undefined) throw rejected;
        const agent = agents.get(proof.ticket);
        if (agent !== undefined) {
          const { input } = agent;
          if (
            input.artifactId !== claims.artifactId ||
            input.epoch !== claims.epoch ||
            claims.permission !== 'edit' ||
            claims.authority.kind !== 'access-credential' ||
            claims.authority.actorId !== input.actorId
          )
            throw rejected;
        }

        const bytes = frameBytes(first);
        const { authority } = claims;
        const defaultName =
          authority.kind === 'access-credential'
            ? 'Agent'
            : authority.kind === 'human-session'
              ? 'Collaborator'
              : 'Visitor';
        const invalidated = new AbortController();
        const context: Context = {
          claims,
          socket,
          signal: AbortSignal.any([
            signal,
            invalidated.signal,
            ...(agent?.input.signal === undefined ? [] : [agent.input.signal]),
          ]),
          invalidated,
          syncRequested: false,
          agent,
          name: (
            agent?.input.name ??
            options.actorName?.(claims) ??
            ('displayName' in authority ? authority.displayName : undefined) ??
            defaultName
          ).slice(0, 128),
          address: readFrame(bytes).address,
          budget: createFrameBudget(),
          ready: { connected: false },
        };
        const transport = boundedTransport(socket);
        const connection = hocuspocus.handleConnection(transport, SOCKET_REQUEST, context);
        const keepalive = setInterval(() => transport.send(YJS_PING), KEEPALIVE_MS).unref();
        sockets.set(socket, context);
        socket.once('close', () => {
          clearInterval(keepalive);
          sockets.delete(socket);
          connection.handleClose();
        });
        socket.on('message', (data, binary) =>
          attachMessage(context, { data, binary }, connection),
        );
        connection.handleMessage(bytes);
      },
      decodeYjsTicket,
    );
  }

  const runAgentSession = createYjsAgentRunner({
    peers: agents,
    pacing: options.pacing ?? 'auto',
    commitTimeoutMs: options.commitTimeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS,
    beginOperation: (input) => track(options.repositories.beginOperation(input)),
    viewerCount({ artifactId, epoch }) {
      return [...sockets.values()].filter(
        ({ claims, agent, signal, ready }) =>
          claims.artifactId === artifactId &&
          claims.epoch === epoch &&
          agent === undefined &&
          ready.connected &&
          !signal.aborted,
      ).length;
    },
  });

  async function broadcastSlot(artifactId: string, slotName: string, version?: number) {
    const document = hocuspocus.documents.get(artifactId);
    const room = document === undefined ? undefined : rooms.get(document);
    if (document === undefined || room === undefined) return;
    const { epoch } = room;
    const message = `slot: ${slotName} ${version === undefined ? 'settings' : `v${version}`}`;
    document.broadcastStateless(message, (c) => activeConnection(c, epoch) && !visitor(c));
    if (!document.getConnections().some((c) => activeConnection(c, epoch) && visitor(c))) return;
    const settings = await options.repositories.getSettings(artifactId);
    const type = settings?.liveType;
    if (settings?.epoch !== epoch || type === undefined || type === 'board') return;
    const names = await committedSlotNames(options.repositories, {
      artifactId,
      epoch,
      liveType: type,
    });
    if (names?.has(slotName))
      document.broadcastStateless(message, (c) => activeConnection(c, epoch) && visitor(c));
  }

  return {
    register,
    async drain(): Promise<void> {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    slotChanged(artifactId: string, slotName: string, version?: number): void {
      void track(broadcastSlot(artifactId, slotName, version)).catch(
        options.reportError ?? (() => undefined),
      );
    },
    lockChanged(artifactId: string): void {
      const document = hocuspocus.documents.get(artifactId);
      const room = document === undefined ? undefined : rooms.get(document);
      if (room !== undefined) room.settings = undefined;
    },
    compact(
      key: LiveEpoch,
      transaction?: Pick<LiveRepositories, 'readState' | 'compact' | 'getFrozenGroup'>,
    ) {
      return track(
        transaction === undefined
          ? options.repositories.transaction(key.artifactId, (repository) =>
              compactYjsState(key, repository),
            )
          : compactYjsState(key, transaction),
      );
    },
    epochChanged({ artifactId, epoch }: LiveEpoch): void {
      for (const context of sockets.values()) {
        if (context.claims.artifactId === artifactId && context.claims.epoch < epoch) {
          context.invalidated.abort();
          context.socket.close(YJS_EPOCH_CHANGED_CLOSE_CODE, 'Live document epoch changed');
        }
      }
    },
    runAgentSession(input: Parameters<typeof runAgentSession>[0]) {
      return track(runAgentSession(input));
    },
  };
}
