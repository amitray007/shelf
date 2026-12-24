import * as syncCore from '@tldraw/sync-core';
import type { TLPersistentClientSocket } from '@tldraw/sync-core';
import { squashRecordDiffs, type RecordsDiff, type TLRecord, type TLStore } from 'tldraw';

import type { LiveSyncSource, LiveSyncState } from '../editor-module.js';
import { dueViewerRenewal } from '../../viewer-session.js';

interface DataFrame {
  type: 'push_result';
  clientClock: number;
  serverClock: number;
  action: 'commit' | 'discard' | { rebaseWithDiff: BoardDiff };
}

interface PatchFrame {
  type: 'patch';
  serverClock: number;
  diff: BoardDiff;
}

interface ConnectFrame {
  type: 'connect';
  connectRequestId: string;
  hydrationType: 'wipe_all' | 'wipe_presence';
  serverClock: number;
  diff: BoardDiff;
  schema: unknown;
  protocolVersion: number;
  isReadonly: boolean;
}

type BoardPatch = Record<string, BoardValueOp>;
type BoardValueOp =
  | ['put', unknown]
  | ['delete']
  | ['patch', BoardPatch]
  | ['append', unknown[] | string, number];
type BoardOp = ['put', TLRecord] | ['patch', BoardPatch] | ['remove'];
type BoardDiff = Record<string, BoardOp>;
type BoardEdits = RecordsDiff<TLRecord>;

type Incoming =
  | DataFrame
  | PatchFrame
  | ConnectFrame
  | { type: 'data'; data: (DataFrame | PatchFrame)[] }
  | { type: 'custom'; data: unknown }
  | { type: 'other' };
type Outgoing = object & { type?: string; clientClock?: number; diff?: BoardDiff };

// The pinned SDK exports these protocol helpers at runtime and omits their public types.
const { ClientWebSocketAdapter, applyObjectDiff, diffRecord, getNetworkDiff } =
  syncCore as unknown as {
    ClientWebSocketAdapter: new (uri: () => Promise<string>) => TLPersistentClientSocket;
    applyObjectDiff(record: TLRecord, patch: BoardPatch): TLRecord;
    diffRecord(before: object, after: object): BoardPatch | null;
    getNetworkDiff(edits: BoardEdits): BoardDiff | null;
  };

export function boardSharePath(source: LiveSyncSource | undefined): string | undefined {
  if (source?.kind === 'public') {
    return `/api/v1/public/shares/by-selector/${encodeURIComponent(source.selector)}/live`;
  }
  if (source?.kind === 'protected') {
    return `/api/v1/public/shares/${encodeURIComponent(source.shareId)}/live`;
  }
  return undefined;
}

interface BoardTicket {
  ticket: string;
  epoch: number;
}

async function mintTicket(
  source: LiveSyncSource,
  artifactId: string,
  edit: boolean,
  signal: AbortSignal,
): Promise<BoardTicket> {
  const path = boardSharePath(source) ?? '/api/v1/live';
  // A share ticket is authorized by the preview cookie, which renewal replaces.
  if (source.kind === 'protected') await dueViewerRenewal();
  const response = await fetch(`${path}/tickets`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'tldraw',
      permission: edit ? 'edit' : 'view',
      ...(source.kind === 'member' ? { artifactId } : {}),
    }),
    signal,
  });
  if (response.status === 403 && edit) return mintTicket(source, artifactId, false, signal);
  if (!response.ok) throw new Error('Whiteboard connection unavailable.');
  const result: unknown = await response.json();
  if (
    typeof result !== 'object' ||
    result === null ||
    !('ticket' in result) ||
    typeof result.ticket !== 'string' ||
    !/^[\w-]{43}$/u.test(result.ticket) ||
    !('epoch' in result) ||
    typeof result.epoch !== 'number' ||
    !Number.isSafeInteger(result.epoch) ||
    result.epoch < 0
  )
    throw new Error('Invalid whiteboard ticket.');
  return { ticket: result.ticket, epoch: result.epoch };
}

interface BoardConnectionOptions {
  source: LiveSyncSource;
  artifactId: string;
  edit: boolean;
  onFrame(message: Incoming): void;
  onPush(clientClock: number, diff: BoardDiff): void;
  onDisconnect(): void;
  onEpochChanged(): void;
  onRoomChanged(): void;
}

function boardRoomId(data: unknown): string | undefined {
  if (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'board-room' &&
    'roomId' in data &&
    typeof data.roomId === 'string'
  )
    return data.roomId;
}

export class BoardSocket extends ClientWebSocketAdapter {
  readonly #abort: AbortController;
  readonly #options: BoardConnectionOptions;
  readonly #ticket: { current?: BoardTicket };
  #roomId: string | undefined;

  constructor(options: BoardConnectionOptions) {
    const abort = new AbortController();
    const pending: { current?: BoardTicket } = {};
    super(async () => {
      const next = await mintTicket(options.source, options.artifactId, options.edit, abort.signal);
      if (pending.current !== undefined && pending.current.epoch !== next.epoch) {
        options.onEpochChanged();
        throw new Error('Whiteboard was restored.');
      }
      pending.current = next;
      return new URL('/api/v1/live/connect', location.href).href;
    });
    this.#options = options;
    this.#abort = abort;
    this.#ticket = pending;
    this.onReceiveMessage((message) => {
      const frame = message as Incoming;
      if (frame.type === 'custom') {
        const { data } = frame;
        if (
          options.edit &&
          typeof data === 'object' &&
          data !== null &&
          'type' in data &&
          data.type === 'board-resync'
        ) {
          this.close();
          options.onRoomChanged();
          return;
        }
        this.#roomId = boardRoomId(data) ?? this.#roomId;
      }
      if (frame.type === 'connect') {
        // Inspect the Store after SDK hydration, before its frame-throttled replay.
        queueMicrotask(() => {
          if (this.connectionStatus === 'online') options.onFrame(frame);
        });
      } else options.onFrame(frame);
    });
    this.onStatusChange(({ status }) => {
      if (status !== 'online') options.onDisconnect();
    });
  }

  override sendMessage(message: Outgoing): void {
    if (message.type === 'connect') {
      super.sendMessage({
        ...message,
        artifactId: this.#options.artifactId,
        engine: 'tldraw',
        ticket: this.#ticket.current?.ticket,
        roomId: this.#roomId,
        resyncOnRoomChange: this.#options.edit,
      });
      return;
    }
    if (
      message.type === 'push' &&
      message.diff !== undefined &&
      message.clientClock !== undefined &&
      this.connectionStatus === 'online'
    ) {
      this.#options.onPush(message.clientClock, message.diff);
    }
    super.sendMessage(message);
  }

  override close(): void {
    this.#abort.abort();
    super.close();
  }
}

type SaveState = Pick<LiveSyncState, 'save' | 'lostEdits'>;

export function trackBoardAssetCommits() {
  let visibleClock = 0;
  let committedClock = -1;
  const waiting = new Map<number, { promise: Promise<boolean>; finish(ready: boolean): void }>();
  return {
    receive(frame: Incoming) {
      for (const event of frame.type === 'data' ? frame.data : [frame]) {
        if (event.type === 'connect') {
          visibleClock = event.serverClock;
          committedClock = -1;
        } else if (event.type === 'patch') visibleClock = event.serverClock;
      }
    },
    saved(data: unknown) {
      if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== 'saved' ||
        !('documentClock' in data) ||
        typeof data.documentClock !== 'number' ||
        !Number.isSafeInteger(data.documentClock)
      )
        return;
      committedClock = Math.max(committedClock, data.documentClock);
      for (const [clock, pending] of waiting) if (clock <= committedClock) pending.finish(true);
    },
    ready(): boolean | Promise<boolean> {
      const clock = visibleClock;
      if (clock <= committedClock) return true;
      const pending = waiting.get(clock);
      if (pending !== undefined) return pending.promise;
      const result = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => finish(false), 5_500);
      function finish(ready: boolean) {
        clearTimeout(timer);
        waiting.delete(clock);
        result.resolve(ready);
      }
      waiting.set(clock, { promise: result.promise, finish });
      return result.promise;
    },
  };
}

function applyBoardOp(before: TLRecord | undefined, operation: BoardOp): TLRecord | undefined {
  if (operation[0] === 'put') return operation[1];
  if (operation[0] === 'patch' && before !== undefined)
    return applyObjectDiff(before, operation[1]);
  return undefined;
}

function includesBoardPatch(record: unknown, patch: BoardPatch): boolean {
  if (typeof record !== 'object' || record === null) return false;
  return Object.entries(patch).every(([key, operation]) => {
    const value = (record as Record<string, unknown>)[key];
    switch (operation[0]) {
      case 'put':
        return diffRecord({ value }, { value: operation[1] }) === null;
      case 'delete':
        return !Object.hasOwn(record, key);
      case 'patch':
        return includesBoardPatch(value, operation[1]);
      case 'append': {
        const [, suffix, offset] = operation;
        if (typeof value === 'string')
          return value.slice(offset, offset + suffix.length) === suffix;
        return (
          Array.isArray(value) &&
          diffRecord({ value: value.slice(offset, offset + suffix.length) }, { value: suffix }) ===
            null
        );
      }
      default:
        return false;
    }
  });
}

function includesBoardEdit(record: TLRecord | undefined, operation: BoardOp): boolean {
  if (operation[0] === 'remove') return record === undefined;
  if (operation[0] === 'patch') return includesBoardPatch(record, operation[1]);
  return record !== undefined && diffRecord(record, operation[1]) === null;
}

function reconcileBoardEdits(
  records: ReadonlyMap<string, TLRecord>,
  diff: BoardDiff,
  store: TLStore,
) {
  const edits: BoardEdits = { added: {}, removed: {}, updated: {} };
  let hydrated = false;
  let dropped = false;
  for (const [id, operation] of Object.entries(diff)) {
    const before = records.get(id);
    const after = store.get(id as TLRecord['id']);
    dropped ||= !includesBoardEdit(after, operation);
    if (includesBoardEdit(before, operation)) {
      hydrated = true;
    } else if (before === undefined && after !== undefined) {
      edits.added[after.id] = after;
    } else if (before !== undefined) {
      if (after === undefined) edits.removed[before.id] = before;
      else if (diffRecord(before, after) !== null) edits.updated[after.id] = [before, after];
    }
  }
  return { edits, hydrated, dropped };
}

export function trackBoardSaves(onChange: (state: SaveState) => void) {
  // Only server-accepted records belong here. The editor's Store includes speculative changes.
  const confirmed = new Map<string, TLRecord>();
  const pending = new Map<number, { edits: BoardEdits | null; diff: BoardDiff; replay: boolean }>();
  let store: TLStore | undefined;
  let queued: BoardEdits | null = null;
  let replayQueued = false;
  let hydratedClock: number | undefined;
  let acknowledgedClock = -1;
  let savedClock = -1;
  let sequence: number | null = null;
  let roomId: string | undefined;
  let lost = false;
  let lostOnRestart = false;
  let lostOnRebase = false;
  let reconnecting = false;

  function unsaved() {
    return (
      queued !== null ||
      pending.size > 0 ||
      hydratedClock !== undefined ||
      acknowledgedClock > savedClock
    );
  }

  function applyConfirmed(diff: BoardDiff) {
    for (const [id, operation] of Object.entries(diff)) {
      const record = applyBoardOp(confirmed.get(id), operation);
      if (record === undefined) confirmed.delete(id);
      // Presence is replaced on each handshake and has no document durability.
      else if (record.typeName !== 'instance_presence') confirmed.set(id, record);
    }
  }

  function receiveData(event: DataFrame | PatchFrame) {
    if (event.type === 'patch') {
      applyConfirmed(event.diff);
      return;
    }
    const push = pending.get(event.clientClock);
    if (!push) return;
    pending.delete(event.clientClock);
    if (event.action === 'commit') applyConfirmed(push.diff);
    else if (event.action !== 'discard') applyConfirmed(event.action.rebaseWithDiff);
    const dropped =
      push.replay &&
      Object.entries(push.diff).some(
        ([id, operation]) => !includesBoardEdit(confirmed.get(id), operation),
      );
    lostOnRebase ||= dropped;
    if (event.action === 'discard' && (!push.replay || dropped)) lost = true;
    else {
      acknowledgedClock = Math.max(acknowledgedClock, event.serverClock);
      if (!unsaved()) lost = false;
    }
    publish();
  }

  function receiveConnect(event: ConnectFrame) {
    if (event.hydrationType === 'wipe_all') confirmed.clear();
    applyConfirmed(event.diff);
    if (!reconnecting) return;
    reconnecting = false;

    const diff = queued === null ? null : getNetworkDiff(queued);
    if (diff === null || store === undefined) {
      queued = null;
      return;
    }
    const { edits, hydrated, dropped } = reconcileBoardEdits(confirmed, diff, store);
    queued = getNetworkDiff(edits) === null ? null : edits;
    replayQueued = queued !== null;
    if (hydrated) hydratedClock = event.serverClock;
    lostOnRebase ||= dropped;
    publish();
  }

  function publish() {
    onChange({
      save: {
        editedThrough: unsaved() ? (sequence ?? 0) + 1 : null,
        persistedThrough: sequence,
      },
      lostEdits: lost || lostOnRestart || lostOnRebase,
    });
  }

  return {
    observe(next: TLStore) {
      store = next;
      const stop = next.listen(
        ({ changes }) => {
          queued = queued === null ? changes : squashRecordDiffs([queued, changes]);
          publish();
        },
        { source: 'user', scope: 'document' },
      );
      return () => {
        stop();
        if (store === next) store = undefined;
      };
    },
    sent(clientClock: number, diff: BoardDiff) {
      pending.set(clientClock, { edits: queued, diff, replay: replayQueued });
      queued = null;
      replayQueued = false;
      publish();
    },
    receive(event: Incoming) {
      if (event.type === 'connect') receiveConnect(event);
      if (event.type === 'data') {
        for (const entry of event.data) receiveData(entry);
      } else if (event.type === 'push_result' || event.type === 'patch') {
        receiveData(event);
      }
    },
    saved(data: unknown) {
      const nextRoomId = boardRoomId(data);
      if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        (data.type !== 'saved' && nextRoomId === undefined) ||
        !('documentClock' in data) ||
        typeof data.documentClock !== 'number' ||
        !Number.isSafeInteger(data.documentClock) ||
        !('sequence' in data) ||
        typeof data.sequence !== 'number' ||
        !Number.isSafeInteger(data.sequence) ||
        data.sequence < (sequence ?? 0)
      )
        return;
      const firstRoom = roomId === undefined && nextRoomId !== undefined;
      if (nextRoomId !== undefined && roomId !== nextRoomId) {
        // An acknowledgement from the previous room cannot be covered by a reused clock.
        lostOnRestart ||= acknowledgedClock > savedClock;
        acknowledgedClock = -1;
        savedClock = -1;
        roomId = nextRoomId;
      }
      if (data.documentClock < savedClock) return;
      if (nextRoomId !== undefined && hydratedClock !== undefined) {
        acknowledgedClock = Math.max(acknowledgedClock, hydratedClock);
        hydratedClock = undefined;
      }
      savedClock = data.documentClock;
      if (!firstRoom) sequence = data.sequence;
      if (!unsaved()) lost = false;
      publish();
    },
    disconnected() {
      lost ||= unsaved();
      lostOnRebase ||= hydratedClock !== undefined;
      hydratedClock = undefined;
      const edits = [...pending.values()].flatMap((push) =>
        push.edits === null ? [] : [push.edits],
      );
      if (queued !== null) edits.push(queued);
      queued = edits.length === 0 ? null : squashRecordDiffs(edits);
      pending.clear();
      reconnecting = true;
      publish();
    },
    lostEdits() {
      store?._flushHistory();
      return unsaved() || lost || lostOnRestart || lostOnRebase;
    },
  };
}
