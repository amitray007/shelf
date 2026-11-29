import * as syncCore from '@tldraw/sync-core';
import type { TLPersistentClientSocket } from '@tldraw/sync-core';

import type { LiveSyncSource, LiveSyncState } from '../editor-module.js';

interface DataFrame {
  type: 'push_result';
  clientClock: number;
  serverClock: number;
  action: 'commit' | 'discard' | object;
}

interface PatchFrame {
  type: 'patch' | 'connect';
  serverClock: number;
}
type Incoming =
  | DataFrame
  | PatchFrame
  | { type: 'data'; data: (DataFrame | PatchFrame)[] }
  | { type: 'other' };
type Outgoing = object & { type?: string; clientClock?: number; diff?: unknown };

// The pinned SDK exports its reconnecting adapter at runtime, but omits it from its public types.
const { ClientWebSocketAdapter } = syncCore as unknown as {
  ClientWebSocketAdapter: new (uri: () => Promise<string>) => TLPersistentClientSocket;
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
  onPush(clientClock: number): void;
  onDisconnect(): void;
  onEpochChanged(): void;
}

export class BoardSocket extends ClientWebSocketAdapter {
  readonly #abort: AbortController;
  readonly #options: BoardConnectionOptions;
  readonly #ticket: { current?: BoardTicket };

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
    this.onReceiveMessage((message) => options.onFrame(message as Incoming));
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
      });
      return;
    }
    if (
      message.type === 'push' &&
      message.diff !== undefined &&
      message.clientClock !== undefined &&
      this.connectionStatus === 'online'
    ) {
      this.#options.onPush(message.clientClock);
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

export function trackBoardSaves(onChange: (state: SaveState) => void) {
  const pending = new Map<number, number | null>();
  let queued = false;
  let savedClock = -1;
  let sequence: number | null = null;
  let lost = false;

  function coverPushes() {
    for (const [id, clock] of pending) {
      if (clock !== null && clock <= savedClock) pending.delete(id);
    }
    if (pending.size === 0 && !queued) lost = false;
  }

  function receiveData(event: Incoming) {
    if (event.type === 'push_result' && pending.has(event.clientClock)) {
      if (event.action === 'discard') {
        pending.delete(event.clientClock);
        lost = true;
      } else {
        pending.set(event.clientClock, event.serverClock);
        coverPushes();
      }
      publish();
    }
  }

  function publish() {
    onChange({
      save: {
        editedThrough: queued || pending.size > 0 ? (sequence ?? 0) + 1 : null,
        persistedThrough: sequence,
      },
      lostEdits: lost,
    });
  }

  return {
    localEdit() {
      queued = true;
      publish();
    },
    sent(clientClock: number) {
      queued = false;
      pending.set(clientClock, null);
      publish();
    },
    receive(event: Incoming) {
      if (event.type !== 'data' && event.type !== 'push_result') return;
      if (event.type === 'data') {
        for (const entry of event.data) receiveData(entry);
      } else {
        receiveData(event);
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
        !Number.isSafeInteger(data.documentClock) ||
        data.documentClock < savedClock ||
        !('sequence' in data) ||
        typeof data.sequence !== 'number' ||
        !Number.isSafeInteger(data.sequence) ||
        data.sequence < (sequence ?? 0)
      )
        return;
      savedClock = data.documentClock;
      sequence = data.sequence;
      coverPushes();
      publish();
    },
    disconnected() {
      lost ||= queued || pending.size > 0;
      // The SDK may replay outstanding diffs with new client clocks after reconnect.
      queued = lost;
      pending.clear();
      publish();
    },
    lostEdits: () => lost,
  };
}
