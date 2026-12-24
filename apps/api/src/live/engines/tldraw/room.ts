import { createHash, randomUUID } from 'node:crypto';
import type { LiveBoardOperation } from '@shelf/contracts';
import {
  assertLiveSnapshotLimits,
  AuthorizationDeniedError,
  type CommittedLiveUpdate,
  type LiveEditOperation,
  type LiveGroupingService,
  type LiveMemberAuthority,
  type LiveRepositories,
  type LiveState,
  ShelfCoreError,
} from '@shelf/core';
import {
  InMemorySyncStorage,
  JsonChunkAssembler,
  type RoomSnapshot,
  TLSocketRoom,
} from '@tldraw/sync-core';
import type { TLRecord } from '@tldraw/tlschema';
import type { WebSocket } from 'ws';

import type { LiveAgentPacing } from '../../../server-config.js';
import type { LiveFirstMessage } from '../../engines.js';
import { agentBatchSize, waitForAgentCursor } from '../agent-pacing.js';
import { createFrameBudget } from '../frame-budget.js';
import { boundedTransport } from '../transport.js';
import type { BoardAgentCursor } from './agent-presence.js';
import {
  boardAgentSteps,
  type BoardAgentStep,
  boardStepOperation,
  planBoardAgentSteps,
  stageBoardAgentBatch,
} from './agent-steps.js';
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
// One edit can carry the whole 10 MiB board state, plus its message envelope.
const MAX_EDIT_BYTES = 12 * 1024 * 1024;

export interface ApplyBoardOperationsInput {
  artifactId: string;
  actorId: string;
  operations: readonly LiveBoardOperation[];
  idempotencyKey: string;
  status?: string;
  name?: string;
  authority: LiveMemberAuthority;
  signal?: AbortSignal;
}

export interface BoardEditResult {
  epoch: number;
  committedSequence: number;
  committedProgress: number;
}

export interface BoardRoomDependencies {
  repositories: LiveRepositories;
  grouping: LiveGroupingService;
  pacing?: LiveAgentPacing;
  now(): Date;
  onError(error: unknown): void;
}

type OpenAgentCursor = () => Promise<BoardAgentCursor>;

interface BoardEdit {
  actorId: string;
  requiresOpen: boolean;
  at: Date;
}

interface DirtyBatch extends BoardEdit {
  since: number;
  clock: number;
  snapshot?: RoomSnapshot;
}

export class BoardRoom {
  readonly epoch: number;
  readonly #artifactId: string;
  readonly #roomId = randomUUID();
  readonly #storage: InMemorySyncStorage<TLRecord>;
  readonly #room: TLSocketRoom<TLRecord, BoardPeer>;
  readonly #dependencies: BoardRoomDependencies;
  readonly #evict: () => void;
  readonly #peers = new Map<string, { socket: WebSocket; peer: BoardPeer }>();
  readonly #pending: DirtyBatch[] = [];
  readonly #waitingPushes: (() => void)[] = [];
  #inFlight: DirtyBatch | undefined;
  #writer: Promise<void> | undefined;
  #agents = Promise.resolve();
  #agentActive = false;
  #agentWriting = false;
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
    return oldest !== undefined && performance.now() - oldest.since >= PAUSE_MS;
  }

  attach(socket: WebSocket, peer: BoardPeer, signal: AbortSignal, first: LiveFirstMessage): void {
    if (signal.aborted || this.#closed) {
      socket.terminate();
      return;
    }
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const sessionId = randomUUID();
    const transport = boundedTransport(socket);
    this.#peers.set(sessionId, { socket, peer });
    this.#room.handleSocketConnect({
      sessionId,
      socket: transport,
      meta: peer,
      isReadonly: !peer.writable,
      objectAccess: peer.writable ? 'write' : 'read',
    });
    const assembler = new JsonChunkAssembler();
    const budget = createFrameBudget(peer.writable ? MAX_EDIT_BYTES : undefined);
    let connectReceived = false;
    let pendingBytes = 0;
    let pendingFrames = 0;
    const closeOnError = (work: () => void) => {
      try {
        work();
      } catch (error) {
        socket.terminate();
        this.#dependencies.onError(error);
      }
    };
    const handleFrame = (data: LiveFirstMessage['data'], binary: boolean) => {
      // Terminating now could drop the close code. The socket ends a close that gets no answer.
      if (socket.readyState === socket.CLOSING) return;
      if (binary || signal.aborted || this.#closed || socket.readyState !== socket.OPEN) {
        socket.terminate();
        return;
      }
      const bytes = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (peer.writable && pendingBytes + bytes.byteLength > MAX_EDIT_BYTES) {
        // A plain disconnect makes the editor resend the same edit without end.
        this.#room.closeSession(sessionId, 'LIVE_STATE_TOO_LARGE');
        return;
      }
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
      const bytesToRelease = pendingBytes;
      const framesToRelease = pendingFrames;
      pendingBytes = 0;
      pendingFrames = 0;
      if ('error' in assembled || assembled.data === null || typeof assembled.data !== 'object') {
        socket.terminate();
        return;
      }
      const message = assembled.data as Record<string, unknown>;
      const dispatch = () => {
        budget.release(bytesToRelease, framesToRelease);
        if (signal.aborted || this.#closed || socket.readyState !== socket.OPEN) return;
        const forward = () =>
          this.#room.handleSocketMessage(sessionId, JSON.stringify(message), transport);
        if (message.type === 'connect') {
          // tldraw opens a new socket to reconnect. Each connect can send the whole board.
          if (connectReceived) {
            socket.terminate();
            return;
          }
          connectReceived = true;
          delete message.ticket;
          if (message.roomId !== this.#roomId) {
            if (typeof message.roomId === 'string' && message.resyncOnRoomChange === true) {
              // tldraw replays speculative edits even when the handshake wipes the document.
              socket.send(JSON.stringify({ type: 'custom', data: { type: 'board-resync' } }));
              socket.close();
              return;
            }
            message.lastServerClock = -1;
          }
          delete message.roomId;
          delete message.resyncOnRoomChange;
          forward();
          this.#room.sendCustomMessage(sessionId, {
            ...this.#saveMessage(),
            type: 'board-room',
            roomId: this.#roomId,
          });
          return;
        }
        if (
          message.type === 'push' &&
          message.diff !== undefined &&
          peer.writable &&
          peer.actorId !== undefined
        ) {
          this.#applyPush(peer.actorId, peer.requiresOpen === true, forward);
        } else {
          forward();
        }
      };
      if (message.type === 'push') {
        const push = message as unknown as BoardPush;
        sanitizePresence(push, peer);
        if (
          push.diff !== undefined &&
          peer.writable &&
          (this.#draining || (!this.#agentWriting && this.#writesPaused()))
        ) {
          socket.terminate();
          return;
        }
        if (
          peer.writable &&
          (this.#agentWriting ||
            this.#waitingPushes.length > 0 ||
            (push.diff !== undefined && this.#pending.length >= MAX_PENDING_SNAPSHOTS))
        ) {
          // Keep push acknowledgements in order and retain the frame budget until dispatch.
          this.#waitingPushes.push(() => closeOnError(dispatch));
          return;
        }
      }
      dispatch();
    };
    const receive = (data: LiveFirstMessage['data'], binary: boolean) =>
      closeOnError(() => handleFrame(data, binary));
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

  #applyPush(actorId: string, requiresOpen: boolean, forward: () => void): void {
    const last = this.#pending.at(-1);
    const coalesce = last?.actorId === actorId && last.requiresOpen === requiresOpen;
    // Grouping needs the exact state before the next actor's edits.
    const boundary = last !== undefined && !coalesce ? this.#storage.getSnapshot() : undefined;
    const previous = this.#storage.getClock();
    forward();
    const clock = this.#storage.getClock();
    if (clock === previous) return;
    if (last !== undefined && boundary !== undefined) last.snapshot = boundary;
    const batch = {
      actorId,
      requiresOpen,
      since: coalesce ? last.since : performance.now(),
      at: this.#dependencies.now(),
      clock,
    };
    if (coalesce) this.#pending[this.#pending.length - 1] = batch;
    else this.#pending.push(batch);
    this.#armDeadline();
    if (!coalesce && this.#pending.length === 2) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = undefined;
    }
    this.#saveTimer ??= setTimeout(
      () => {
        this.#saveTimer = undefined;
        void this.#flush().catch(() => undefined);
      },
      this.#pending.length > 1 ? 0 : FLUSH_MS,
    ).unref();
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
    edit: BoardEdit,
    snapshot: { state: Uint8Array; assets: string[] },
  ): Promise<CommittedLiveUpdate> {
    if (
      edit.requiresOpen &&
      (await repositories.getSettings(this.#artifactId))?.editMode !== 'open'
    )
      throw new ShelfCoreError(
        'LIVE_ARTIFACT_LOCKED',
        'The board no longer permits browser edits.',
        {
          retryable: false,
        },
      );
    const { assets } = snapshot;
    assertLiveSnapshotLimits(snapshot.state.byteLength, assets.length);
    for (const path of assets) {
      if ((await repositories.readLiveAsset(this.#artifactId, path)) === undefined) {
        throw new ShelfCoreError('INVALID_REQUEST', 'A referenced board asset does not exist.', {
          retryable: false,
        });
      }
    }
    const update = { ...this.#epoch(), actorId: edit.actorId, at: edit.at };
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
    if (this.#writer !== undefined) return this.#writer;
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    this.#writer = this.#drain().finally(() => {
      this.#writer = undefined;
    });
    return this.#writer;
  }

  #encodeSnapshot(snapshot: RoomSnapshot) {
    return {
      state: encodeBoardSnapshot(snapshot),
      assets: boardSnapshotAssets(snapshot, this.#artifactId),
    };
  }

  #dispatchWaitingPushes(): void {
    while (
      !this.#closed &&
      !this.#agentWriting &&
      this.#pending.length < MAX_PENDING_SNAPSHOTS &&
      !this.#writesPaused()
    ) {
      const dispatch = this.#waitingPushes.shift();
      if (dispatch === undefined) return;
      dispatch();
    }
  }

  async #drain(): Promise<void> {
    try {
      while (!this.#closed && this.#pending.length > 0) {
        const batch = this.#pending.shift() as DirtyBatch;
        this.#inFlight = batch;
        const snapshot = this.#encodeSnapshot(batch.snapshot ?? this.#storage.getSnapshot());
        const update = await this.#dependencies.repositories.transaction(
          this.#artifactId,
          (repositories) => this.#commit(repositories, batch, snapshot),
        );
        this.#saved(update, batch.clock);
        this.#inFlight = undefined;
        this.#dispatchWaitingPushes();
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
    const steps = boardAgentSteps(input.operations);
    let operation: LiveEditOperation | undefined;
    try {
      await this.#openAgentPresence(input, openCursor);
      operation = await this.#beginOperation(input, steps);
      if (operation.status === 'pending') {
        const batchSize = agentBatchSize(steps.length - operation.committedProgress);
        let leading = true;
        while (operation.status === 'pending') {
          if (input.signal?.aborted) {
            throw new ShelfCoreError('REQUEST_CANCELLED', 'The board edit was cancelled.', {
              retryable: true,
            });
          }
          if (this.#closed) throw boardConflict('The board room is closed.');
          const from = operation.committedProgress;
          const paced = this.#shouldPace();
          const end = paced ? Math.min(from + batchSize, steps.length) : steps.length;
          if (paced) {
            const step = steps[from];
            if (step !== undefined) this.#moveAgentCursor(step);
            await waitForAgentCursor(leading, input.signal);
          }
          leading = false;
          operation = await this.#commitAgentBatch(
            input,
            operation,
            steps.slice(from, end),
            end === steps.length,
          );
        }
      }
      if (operation.status !== 'complete')
        throw boardConflict('The board target changed during the edit.');
      return {
        epoch: operation.epoch,
        // Older board operations did not record their committed sequence.
        committedSequence: operation.committedSequence ?? this.#sequence,
        committedProgress: input.operations.length,
      };
    } catch (error) {
      const committedProgress =
        operation === undefined
          ? undefined
          : (steps[operation.committedProgress]?.operationIndex ?? input.operations.length);
      if (input.signal?.aborted) {
        throw new ShelfCoreError('REQUEST_CANCELLED', 'The board edit was cancelled.', {
          retryable: true,
          committedProgress: committedProgress ?? 0,
        });
      }
      if (
        error instanceof ShelfCoreError &&
        [
          'AUTHORIZATION_DENIED',
          'INVALID_REQUEST',
          'LIVE_EDIT_CONFLICT',
          'IDEMPOTENCY_CONFLICT',
          'LIVE_STATE_TOO_LARGE',
        ].includes(error.code)
      ) {
        throw new ShelfCoreError(error.code, error.message, {
          retryable: error.retryable,
          committedProgress: committedProgress ?? error.committedProgress ?? 0,
          ...(error.details === undefined ? {} : { details: error.details }),
        });
      }
      this.#fail(error);
      throw error;
    } finally {
      this.#agentCursor?.close();
      this.#agentCursor = undefined;
      if (this.#agentPresence !== undefined) {
        this.#agentPresence = undefined;
        this.#broadcast({ type: 'agentPresence', actorId: input.actorId, active: false });
      }
      this.#agentActive = false;
    }
  }

  #shouldPace(): boolean {
    return (
      this.#dependencies.pacing === 'always' ||
      (this.#dependencies.pacing !== 'off' &&
        this.#room
          .getSessions()
          .some(({ isConnected, meta }) => isConnected && meta.kind !== 'agent'))
    );
  }

  #moveAgentCursor(step: BoardAgentStep): void {
    const cursor = this.#agentCursor;
    if (cursor === undefined) return;
    const staging = new InMemorySyncStorage<TLRecord>({ snapshot: this.#storage.getSnapshot() });
    try {
      staging.transaction((tx) =>
        stageOperations(tx, boardStepOperation(tx, step), {
          move: (position) => cursor.move(position),
        }),
      );
    } catch (error) {
      // The commit path checks and records conflicts against the original plan.
      if (!(error instanceof ShelfCoreError)) throw error;
    }
  }

  async #openAgentPresence(input: ApplyBoardOperationsInput, openCursor: OpenAgentCursor) {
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
      name: input.name ?? input.authority.displayName ?? 'Agent',
      status: input.status ?? 'Editing the board',
      active: true,
    };
    this.#broadcast(this.#agentPresence);
  }

  async #beginOperation(input: ApplyBoardOperationsInput, steps: readonly BoardAgentStep[]) {
    const { operations, actorId, idempotencyKey } = input;
    const digest = createHash('sha256')
      .update(JSON.stringify(canonicalJson(operations)))
      .digest('hex');
    return this.#dependencies.repositories.transaction(this.#artifactId, async (repositories) => {
      if (!(await repositories.isMemberAuthorityActive(input.authority)))
        throw new AuthorizationDeniedError();
      return repositories.beginOperation({
        ...this.#epoch(),
        actorId,
        idempotencyKey,
        requestHash: `sha256:${digest}`,
        preparePlan: async () => planBoardAgentSteps(this.#storage.getSnapshot(), steps),
      });
    });
  }

  async #commitAgentBatch(
    input: ApplyBoardOperationsInput,
    operation: LiveEditOperation,
    steps: readonly BoardAgentStep[],
    final: boolean,
  ): Promise<LiveEditOperation> {
    // Keep the room's clock fixed from staging through durable commit and replay.
    this.#agentWriting = true;
    try {
      await this.#flush();
      if (this.#closed) throw boardConflict('The board room closed before saving.');
      this.#agentDeadline = performance.now();
      this.#armDeadline();
      const result = await this.#dependencies.repositories.transaction(
        this.#artifactId,
        async (repositories) => {
          if (!(await repositories.isMemberAuthorityActive(input.authority)))
            throw new AuthorizationDeniedError();
          return this.#saveAgentBatch(repositories, input, operation, steps, final);
        },
      );
      if (!this.#closed && result.update !== undefined && result.replay !== undefined) {
        const { documentClock } = this.#room.storage.transaction(result.replay);
        this.#saved(result.update, documentClock);
      }
      return result.operation;
    } finally {
      this.#agentDeadline = undefined;
      this.#agentWriting = false;
      this.#dispatchWaitingPushes();
      this.#armDeadline();
    }
  }

  async #saveAgentBatch(
    repositories: LiveRepositories,
    input: ApplyBoardOperationsInput,
    operation: LiveEditOperation,
    steps: readonly BoardAgentStep[],
    final: boolean,
  ) {
    const staging = new InMemorySyncStorage<TLRecord>({ snapshot: this.#storage.getSnapshot() });
    let batch: ReturnType<typeof stageBoardAgentBatch>;
    try {
      batch = stageBoardAgentBatch(
        staging,
        steps,
        operation.plan?.slice(operation.committedProgress),
      );
    } catch (error) {
      if (
        !(error instanceof ShelfCoreError) ||
        !['LIVE_EDIT_CONFLICT', 'INVALID_REQUEST'].includes(error.code)
      )
        throw error;
      return { operation: await repositories.recordProgress({ ...operation, status: 'conflict' }) };
    }
    let update: CommittedLiveUpdate | undefined;
    if (batch.didChange) {
      update = await this.#commit(
        repositories,
        {
          actorId: input.actorId,
          requiresOpen: input.authority.kind === 'human-session',
          at: this.#dependencies.now(),
        },
        this.#encodeSnapshot(staging.getSnapshot()),
      );
    }
    const advanced = await repositories.recordProgress({
      ...operation,
      status: final ? 'complete' : 'pending',
      committedSequence: update?.sequence ?? operation.committedSequence ?? this.#sequence,
      committedProgress: operation.committedProgress + steps.length,
    });
    if (this.#closed) throw boardConflict('The board room closed before saving.');
    return { operation: advanced, replay: batch.result, update };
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
    this.#waitingPushes.length = 0;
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
