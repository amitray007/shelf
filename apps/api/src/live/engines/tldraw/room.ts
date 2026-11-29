import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { LiveBoardOperation } from '@shelf/contracts';
import {
  assertLiveSnapshotLimits,
  AuthorizationDeniedError,
  type CommittedLiveUpdate,
  type LiveGroupingService,
  type LiveMemberAuthority,
  type LiveRepositories,
  type LiveState,
  ShelfCoreError,
} from '@shelf/core';
import { InMemorySyncStorage, JsonChunkAssembler, TLSocketRoom } from '@tldraw/sync-core';
import type { TLRecord } from '@tldraw/tlschema';
import type { WebSocket } from 'ws';

import type { LiveFirstMessage } from '../../engines.js';
import { createFrameBudget } from '../frame-budget.js';
import type { BoardAgentCursor } from './agent-presence.js';
import { boardConflict, stageOperations } from './operations.js';
import {
  authorizeBoardUser,
  type BoardPeer,
  type BoardPush,
  sanitizePresence,
} from './presence.js';
import {
  boardSchema,
  boardSnapshotAssets,
  canonicalJson,
  decodeBoardSnapshot,
  encodeBoardSnapshot,
} from './snapshot.js';

const FLUSH_MS = 150;
const PAUSE_MS = 1_000;
const FAIL_MS = 5_000;
const IDLE_MS = 60_000;
const MAX_PENDING_SNAPSHOTS = 8;

export interface ApplyBoardOperationsInput {
  artifactId: string;
  actorId: string;
  operations: readonly LiveBoardOperation[];
  idempotencyKey: string;
  status?: string;
  name?: string;
  authority: LiveMemberAuthority;
}

export interface BoardEditResult {
  epoch: number;
  committedSequence: number;
  committedProgress: number;
}

export interface BoardRoomDependencies {
  repositories: LiveRepositories;
  grouping: LiveGroupingService;
  now(): Date;
  onError(error: unknown): void;
}

type OpenAgentCursor = () => Promise<BoardAgentCursor>;

interface DirtySnapshot {
  actorId: string;
  requiresOpen: boolean;
  since: number;
  at: Date;
  state: Uint8Array;
  clock: number;
}

export class BoardRoom {
  readonly epoch: number;
  readonly #artifactId: string;
  readonly #storage: InMemorySyncStorage<TLRecord>;
  readonly #room: TLSocketRoom<TLRecord, BoardPeer>;
  readonly #dependencies: BoardRoomDependencies;
  readonly #evict: () => void;
  readonly #peers = new Map<string, { socket: WebSocket; peer: BoardPeer }>();
  readonly #pending: DirtySnapshot[] = [];
  #inFlight: DirtySnapshot | undefined;
  #writer: Promise<void> | undefined;
  #agents = Promise.resolve();
  #agentActive = false;
  #agentDeadline: number | undefined;
  #agentPresence: object | undefined;
  #agentCursor: BoardAgentCursor | undefined;
  #saveTimer: NodeJS.Timeout | undefined;
  #dirtyTimer: NodeJS.Timeout | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #sequence: number;
  #committedClock: number;
  #closed = false;
  #draining = false;

  constructor(state: LiveState, dependencies: BoardRoomDependencies, evict: () => void) {
    this.epoch = state.epoch;
    this.#artifactId = state.artifactId;
    this.#sequence = state.committedSequence;
    this.#dependencies = dependencies;
    this.#evict = evict;
    this.#storage = new InMemorySyncStorage<TLRecord>({
      snapshot: decodeBoardSnapshot(state.state),
    });
    this.#committedClock = this.#storage.getClock();
    this.#room = new TLSocketRoom({
      storage: this.#storage,
      schema: boardSchema,
      authorizeRecord: { user: authorizeBoardUser },
    });
    this.#scheduleIdle();
  }

  get closed(): boolean {
    return this.#closed;
  }

  #writesPaused(): boolean {
    const oldest = this.#inFlight ?? this.#pending[0];
    return (
      this.#closed ||
      this.#draining ||
      this.#agentActive ||
      this.#pending.length >= MAX_PENDING_SNAPSHOTS ||
      (oldest !== undefined && performance.now() - oldest.since >= PAUSE_MS)
    );
  }

  attach(socket: WebSocket, peer: BoardPeer, signal: AbortSignal, first: LiveFirstMessage): void {
    if (signal.aborted || this.#closed) {
      socket.terminate();
      return;
    }
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const sessionId = randomUUID();
    const transport = {
      get readyState() {
        return socket.readyState;
      },
      send: socket.send.bind(socket),
      close: socket.close.bind(socket),
    };
    this.#peers.set(sessionId, { socket, peer });
    this.#room.handleSocketConnect({
      sessionId,
      socket: transport,
      meta: peer,
      isReadonly: !peer.writable,
      objectAccess: peer.writable ? 'write' : 'read',
    });
    const assembler = new JsonChunkAssembler();
    const budget = createFrameBudget();
    let pendingBytes = 0;
    let pendingFrames = 0;
    const receive = (data: LiveFirstMessage['data'], binary: boolean) => {
      if (binary || signal.aborted || this.#closed || socket.readyState !== socket.OPEN) {
        socket.terminate();
        return;
      }
      const bytes = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (!budget.accept(bytes.byteLength)) {
        socket.terminate();
        return;
      }
      pendingBytes += bytes.byteLength;
      pendingFrames += 1;
      let assembled: ReturnType<JsonChunkAssembler['handleMessage']>;
      try {
        assembled = assembler.handleMessage(bytes.toString());
      } catch {
        socket.terminate();
        return;
      }
      if (assembled === null) return;
      budget.release(pendingBytes, pendingFrames);
      pendingBytes = 0;
      pendingFrames = 0;
      if ('error' in assembled || assembled.data === null || typeof assembled.data !== 'object') {
        socket.terminate();
        return;
      }
      const message = assembled.data as Record<string, unknown>;
      if (message.type === 'connect') delete message.ticket;
      if (message.type === 'push') {
        const push = message as unknown as BoardPush;
        sanitizePresence(push, peer);
        if (push.diff !== undefined && peer.writable && this.#writesPaused()) {
          socket.terminate();
          return;
        }
      }
      const previous = this.#storage.getClock();
      this.#room.handleSocketMessage(sessionId, JSON.stringify(assembled.data), transport);
      if (peer.actorId !== undefined && this.#storage.getClock() !== previous) {
        try {
          this.#queueSnapshot(peer.actorId, peer.requiresOpen === true);
        } catch (error) {
          this.#fail(error, peer.actorId);
        }
      }
    };
    const disconnect = () => {
      signal.removeEventListener('abort', disconnect);
      socket.off('message', receive);
      this.#peers.delete(sessionId);
      // Remove presence immediately when the gateway revokes this peer.
      this.#room.closeSession(sessionId);
      this.#scheduleIdle();
      if (peer.writable && ![...this.#peers.values()].some(({ peer: member }) => member.writable)) {
        void this.#sealAfterDisconnect();
      }
    };
    signal.addEventListener('abort', disconnect, { once: true });
    socket.on('message', receive);
    receive(first.data, first.binary);
    if (peer.actorId === undefined) this.#room.sendCustomMessage(sessionId, this.#saveMessage());
    if (this.#agentPresence !== undefined)
      this.#room.sendCustomMessage(sessionId, this.#agentPresence);
  }

  async #sealAfterDisconnect(): Promise<void> {
    try {
      await this.#flush();
      if (
        !this.#closed &&
        !this.#draining &&
        ![...this.#peers.values()].some(({ peer }) => peer.writable)
      ) {
        await this.#dependencies.grouping.lastEditorDisconnected(this.#epoch());
      }
    } catch (error) {
      this.#dependencies.onError(error);
    }
  }

  #epoch() {
    return { artifactId: this.#artifactId, epoch: this.epoch };
  }

  #queueSnapshot(actorId: string, requiresOpen: boolean): void {
    const last = this.#pending.at(-1);
    const coalesce = last?.actorId === actorId && last.requiresOpen === requiresOpen;
    const snapshot = {
      actorId,
      requiresOpen,
      since: coalesce ? last.since : performance.now(),
      at: this.#dependencies.now(),
      state: encodeBoardSnapshot(this.#storage.getSnapshot()),
      clock: this.#storage.getClock(),
    };
    if (coalesce) this.#pending[this.#pending.length - 1] = snapshot;
    else this.#pending.push(snapshot);
    this.#armDeadline();
    this.#saveTimer ??= setTimeout(() => {
      this.#saveTimer = undefined;
      void this.#flush().catch(() => undefined);
    }, FLUSH_MS).unref();
  }

  #armDeadline(): void {
    clearTimeout(this.#dirtyTimer);
    const since = this.#inFlight?.since ?? this.#pending[0]?.since ?? this.#agentDeadline;
    if (this.#closed || since === undefined) return;
    this.#dirtyTimer = setTimeout(
      () => this.#fail(new Error('Board snapshot remained unsaved for five seconds.')),
      Math.max(0, FAIL_MS - (performance.now() - since)),
    ).unref();
  }

  #scheduleIdle(): void {
    if (this.#closed || this.#peers.size > 0 || this.#idleTimer !== undefined) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#peers.size === 0 && this.#writer === undefined && !this.#agentActive) this.close();
      else this.#scheduleIdle();
    }, IDLE_MS).unref();
  }

  #fail(error: unknown, actorId?: string): void {
    const rejected =
      actorId !== undefined &&
      error instanceof ShelfCoreError &&
      (error.code === 'INVALID_REQUEST' || error.code === 'LIVE_STATE_TOO_LARGE')
        ? { actorId, reason: error.code }
        : undefined;
    this.close(rejected);
    this.#dependencies.onError(error);
  }

  async #commit(
    repositories: LiveRepositories,
    snapshot: DirtySnapshot,
  ): Promise<CommittedLiveUpdate> {
    if (
      snapshot.requiresOpen &&
      (await repositories.getSettings(this.#artifactId))?.editMode !== 'open'
    )
      throw new ShelfCoreError(
        'LIVE_ARTIFACT_LOCKED',
        'The board no longer permits browser edits.',
        {
          retryable: false,
        },
      );
    const assets = boardSnapshotAssets(decodeBoardSnapshot(snapshot.state), this.#artifactId);
    assertLiveSnapshotLimits(snapshot.state.byteLength, assets.length);
    for (const path of assets) {
      if ((await repositories.readLiveAsset(this.#artifactId, path)) === undefined) {
        throw new ShelfCoreError('INVALID_REQUEST', 'A referenced board asset does not exist.', {
          retryable: false,
        });
      }
    }
    const update = { ...this.#epoch(), actorId: snapshot.actorId, at: snapshot.at };
    await this.#dependencies.grouping.prepareUpdate(repositories, update);
    if (this.#closed) throw boardConflict('The board room closed before saving.');
    const sequence = await repositories.commitSnapshot({
      ...this.#epoch(),
      state: snapshot.state,
      expectedSequence: this.#sequence,
    });
    const committed = { ...update, sequence };
    await this.#dependencies.grouping.recordUpdate(repositories, committed);
    if (this.#closed) throw boardConflict('The board room closed before saving.');
    return committed;
  }

  #saved(update: CommittedLiveUpdate, clock: number): void {
    this.#sequence = update.sequence;
    this.#committedClock = clock;
    this.#broadcast(this.#saveMessage());
    void this.#dependencies.grouping.onCommittedUpdate(update).catch(this.#dependencies.onError);
  }

  #saveMessage() {
    return {
      type: 'saved',
      epoch: this.epoch,
      sequence: this.#sequence,
      documentClock: this.#committedClock,
    };
  }

  #broadcast(data: object): void {
    if (this.#closed) return;
    for (const { sessionId, isConnected } of this.#room.getSessions()) {
      if (isConnected) this.#room.sendCustomMessage(sessionId, data);
    }
  }

  #flush(): Promise<void> {
    this.#writer ??= this.#drain().finally(() => {
      this.#writer = undefined;
    });
    return this.#writer;
  }

  async #drain(): Promise<void> {
    try {
      while (!this.#closed && this.#pending.length > 0) {
        const snapshot = this.#pending.shift() as DirtySnapshot;
        this.#inFlight = snapshot;
        const update = await this.#dependencies.repositories.transaction(
          this.#artifactId,
          (repositories) => this.#commit(repositories, snapshot),
        );
        this.#saved(update, snapshot.clock);
        this.#inFlight = undefined;
        this.#armDeadline();
      }
    } catch (error) {
      this.#fail(error, this.#inFlight?.actorId);
      throw error;
    }
  }

  apply(input: ApplyBoardOperationsInput, openCursor: OpenAgentCursor): Promise<BoardEditResult> {
    const result = this.#agents.then(() => this.#apply(input, openCursor));
    this.#agents = result.then(() => undefined).catch(() => undefined);
    return result;
  }

  async #apply(
    input: ApplyBoardOperationsInput,
    openCursor: OpenAgentCursor,
  ): Promise<BoardEditResult> {
    if (this.#closed || this.#draining) throw boardConflict('The board room is closed.');
    this.#agentActive = true;
    let cursorMovedAt: number | undefined;
    try {
      await this.#flush();
      if (this.#closed) throw boardConflict('The board room is closed.');
      this.#agentDeadline = performance.now();
      this.#armDeadline();
      try {
        this.#agentCursor = await openCursor();
      } catch (error) {
        if (error instanceof ShelfCoreError) throw error;
        this.#dependencies.onError(error);
      }
      if (this.#closed) throw boardConflict('The board room is closed.');
      this.#agentPresence = {
        type: 'agentPresence',
        kind: 'agent',
        actorId: input.actorId,
        name: input.name ?? input.authority?.displayName ?? 'Agent',
        status: input.status ?? 'Editing the board',
        active: true,
      };
      this.#broadcast(this.#agentPresence);
      return await this.#commitOperations(input, (position) => {
        if (this.#agentCursor === undefined) return;
        this.#agentCursor.move(position);
        cursorMovedAt = performance.now();
      });
    } catch (error) {
      if (
        !(error instanceof ShelfCoreError) ||
        ![
          'AUTHORIZATION_DENIED',
          'INVALID_REQUEST',
          'LIVE_EDIT_CONFLICT',
          'IDEMPOTENCY_CONFLICT',
          'LIVE_STATE_TOO_LARGE',
        ].includes(error.code)
      ) {
        this.#fail(error);
      }
      throw error;
    } finally {
      // Leave time for the sync room to broadcast presence on a fast commit.
      if (!this.#closed && cursorMovedAt !== undefined) {
        await delay(Math.max(0, 150 - (performance.now() - cursorMovedAt)));
      }
      this.#agentCursor?.close();
      this.#agentCursor = undefined;
      if (this.#agentPresence !== undefined) {
        this.#agentPresence = undefined;
        this.#broadcast({ type: 'agentPresence', actorId: input.actorId, active: false });
      }
      this.#agentActive = false;
      this.#agentDeadline = undefined;
      this.#armDeadline();
    }
  }

  async #commitOperations(
    input: ApplyBoardOperationsInput,
    move: BoardAgentCursor['move'],
  ): Promise<BoardEditResult> {
    const { operations, actorId, idempotencyKey } = input;
    const digest = createHash('sha256')
      .update(JSON.stringify(canonicalJson(operations)))
      .digest('hex');
    const requestHash = `sha256:${digest}`;
    const result = await this.#dependencies.repositories.transaction(
      this.#artifactId,
      async (repositories) => {
        if (!(await input.authority.isActive())) throw new AuthorizationDeniedError();
        const operation = await repositories.beginOperation({
          ...this.#epoch(),
          actorId,
          idempotencyKey,
          requestHash,
        });
        if (operation.status === 'complete') return { operation };
        if (operation.status !== 'pending') throw boardConflict('The board operation conflicted.');
        const staging = new InMemorySyncStorage<TLRecord>({
          snapshot: this.#storage.getSnapshot(),
        });
        const {
          didChange,
          documentClock,
          result: replay,
        } = staging.transaction((tx) => stageOperations(tx, operations, move));
        let update: CommittedLiveUpdate | undefined;
        if (didChange) {
          const state = encodeBoardSnapshot(staging.getSnapshot());
          update = await this.#commit(repositories, {
            actorId,
            requiresOpen: input.authority.kind === 'human-session',
            at: this.#dependencies.now(),
            state,
            clock: documentClock,
            since: performance.now(),
          });
        }
        const completed = await repositories.recordProgress({
          ...operation,
          status: 'complete',
          committedSequence: update?.sequence ?? this.#sequence,
          committedProgress: operations.length,
        });
        if (this.#closed) throw boardConflict('The board room closed before saving.');
        return { operation: completed, replay, update };
      },
    );

    if (!this.#closed && result.update !== undefined && result.replay !== undefined) {
      const { documentClock } = this.#room.storage.transaction(result.replay);
      this.#saved(result.update, documentClock);
    }
    const { operation } = result;
    return {
      epoch: operation.epoch,
      // Older board operations did not record their committed sequence.
      committedSequence: operation.committedSequence ?? this.#sequence,
      committedProgress: operation.committedProgress,
    };
  }

  async shutdown(): Promise<void> {
    this.#draining = true;
    await this.#agents;
    try {
      await this.#flush();
    } finally {
      this.close();
    }
  }

  close(rejected?: { actorId: string; reason: string }): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#saveTimer);
    clearTimeout(this.#idleTimer);
    clearTimeout(this.#dirtyTimer);
    this.#agentCursor?.close();
    for (const [sessionId, { socket, peer }] of this.#peers) {
      if (rejected !== undefined && peer.actorId === rejected.actorId) {
        this.#room.closeSession(sessionId, rejected.reason);
      } else {
        socket.terminate();
      }
    }
    this.#room.close();
    this.#evict();
  }
}
