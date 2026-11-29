import { HocuspocusProvider, HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider';
import { createDecoder, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding';
import { Doc } from 'yjs';

import type { LiveSyncSource, LiveSyncState, LiveParticipant } from '../editor-module.js';
import { createLiveSaveTracker } from './save-progress.js';

const EPOCH_CHANGED = 4001;
const SYNC_STEP_TWO = 1;
const SYNC_UPDATE = 2;

class AuthFirstProvider extends HocuspocusProvider {
  override startSync(): void {
    if (this.isAuthenticated) super.startSync();
  }

  override authenticatedHandler(scope: string): void {
    super.authenticatedHandler(scope);
    this.startSync();
  }
}

export async function mintYjsTicket(
  source: LiveSyncSource,
  artifactId: string,
  edit: boolean,
  signal: AbortSignal,
): Promise<
  | { ticket: string; editable: boolean; retryAfter?: never }
  | { ticket?: never; retryAfter?: number }
> {
  let path = '/api/v1/live/tickets';
  if (source.kind === 'protected') {
    path = `/api/v1/public/shares/${encodeURIComponent(source.shareId)}/live/tickets`;
  }
  if (source.kind === 'public') {
    path = `/api/v1/public/shares/by-selector/${encodeURIComponent(source.selector)}/live/tickets`;
  }
  const editable = source.kind === 'member' && edit;
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'yjs',
      permission: editable ? 'edit' : 'view',
      ...(source.kind === 'member' ? { artifactId } : {}),
    }),
    signal,
  });
  if (response.status === 403 && editable) return mintYjsTicket(source, artifactId, false, signal);
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return { retryAfter: seconds > 0 ? seconds * 1000 : 60_000 };
  }
  if (!response.ok) {
    if (response.status >= 500) throw new Error('Live ticket unavailable');
    return {};
  }
  const result: unknown = await response.json();
  if (
    typeof result !== 'object' ||
    result === null ||
    !('ticket' in result) ||
    typeof result.ticket !== 'string' ||
    !/^[\w-]{43}$/u.test(result.ticket)
  )
    throw new Error('Invalid live ticket');
  return { ticket: result.ticket, editable };
}

function collaborators(provider: HocuspocusProvider): LiveParticipant[] {
  const peers: LiveParticipant[] = [];
  for (const [id, state] of provider.awareness?.getStates() ?? []) {
    if (id === provider.document.clientID || typeof state.name !== 'string') continue;
    if (state.kind === 'human') peers.push({ id: String(id), kind: 'human', name: state.name });
    if (state.kind === 'agent' && typeof state.status === 'string') {
      peers.push({ id: String(id), kind: 'agent', name: state.name, status: state.status });
    }
  }
  return peers;
}

function savingFrame(bytes: Uint8Array): boolean | undefined {
  if (bytes.length < 2) return undefined;
  const decoder = createDecoder(bytes);
  readVarString(decoder);
  const type = readVarUint(decoder);
  if (type !== MessageType.Sync) return undefined;
  const message = readVarUint(decoder);
  if (message === SYNC_UPDATE) return true;
  if (message !== SYNC_STEP_TWO) return undefined;
  const update = readVarUint8Array(decoder);
  return update.length === 2 && update[0] === 0 && update[1] === 0 ? undefined : false;
}

export interface YjsConnectionOptions {
  readonly source: LiveSyncSource;
  readonly artifactId: string;
  readonly edit: boolean;
  onState(state: LiveSyncState): void;
  onDocument(provider: HocuspocusProvider | null): void;
}

export function connectLiveYjs(options: YjsConnectionOptions): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let cleanup: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;
  let lostEdits = false;
  const report = (connection: LiveSyncState['connection']) =>
    options.onState({
      connection,
      presence: [],
      save: { editedThrough: null, persistedThrough: null },
      permission: 'read-only',
      lostEdits,
    });

  function retry(wait: number) {
    if (signal.aborted) return;
    cleanup?.();
    cleanup = undefined;
    options.onDocument(null);
    report('offline');
    delay = Math.min(delay * 2, 15_000);
    timeout = setTimeout(() => void connect(), wait);
  }

  async function connect() {
    let result: Awaited<ReturnType<typeof mintYjsTicket>>;
    try {
      result = await mintYjsTicket(options.source, options.artifactId, options.edit, signal);
    } catch {
      retry(delay);
      return;
    }
    if (signal.aborted) return;
    if (!result.ticket) {
      if (result.retryAfter !== undefined) retry(result.retryAfter);
      else report('offline');
      return;
    }

    const { ticket, editable } = result;
    const address = new URL('/api/v1/live/connect', location.href);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    const document = new Doc();
    const tracker = createLiveSaveTracker();
    let ended = false;
    let ready = false;
    let publishQueued = false;

    function end(wait: number) {
      if (ended || signal.aborted) return;
      ended = true;
      lostEdits ||= tracker.progress().editedThrough !== null;
      // Destroy outside the provider's current event dispatch.
      queueMicrotask(() => retry(wait));
    }

    class TrackedSocket extends HocuspocusProviderWebsocket {
      override send(bytes: Uint8Array): void {
        super.send(bytes);
        const edit = editable ? savingFrame(bytes) : undefined;
        if (edit === undefined) return;
        tracker.sent(edit);
        publish();
      }
    }

    const socket = new TrackedSocket({
      url: address.href,
      autoConnect: false,
      maxAttempts: 1,
      timeout: 10_000,
      onMaxAttemptsFailed: () => end(delay),
      onClose: ({ event }) => end(event.code === EPOCH_CHANGED ? 0 : delay),
    });
    const provider = new AuthFirstProvider({
      name: options.artifactId,
      token: ticket,
      document,
      websocketProvider: socket,
      onClose: ({ event }) => end(event.code === EPOCH_CHANGED ? 0 : delay),
      onAuthenticationFailed: () => end(delay),
      onAwarenessUpdate: () => publish(),
      onStateless: ({ payload }) => {
        if (tracker.saved(payload)) publish();
      },
      onSynced: ({ state }) => {
        if (!state || ready || ended) return;
        ready = true;
        delay = 500;
        options.onDocument(provider);
        publish();
      },
    });

    function publish() {
      if (publishQueued) return;
      publishQueued = true;
      // Mounting a caret can update awareness during the editor's render.
      queueMicrotask(publishState);
    }

    function publishState() {
      publishQueued = false;
      if (!ready || ended || signal.aborted) return;
      options.onState({
        connection: 'connected',
        permission: editable ? 'edit' : 'read-only',
        presence: collaborators(provider),
        save: tracker.progress(),
        lostEdits,
      });
    }

    const deadline = setTimeout(() => end(delay), 10_000);
    provider.on('synced', () => clearTimeout(deadline));
    cleanup = () => {
      ended = true;
      clearTimeout(deadline);
      socket.disconnect();
      provider.destroy();
      socket.destroy();
      document.destroy();
    };
    provider.attach();
    void socket.connect().catch(() => end(delay));
  }

  report('connecting');
  void connect();
  return () => {
    controller.abort();
    clearTimeout(timeout);
    cleanup?.();
  };
}
