import { HocuspocusProvider, HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider';
import {
  LIVE_UPDATE_TOO_LARGE_NOTICE,
  LIVE_WS_MESSAGE_TOO_LARGE,
  LIVE_YJS_SAVE_IDS_HEADER,
  LIVE_YJS_SAVE_ID_TRAILER,
  LIVE_YJS_UPDATE_REJECTED,
} from '@shelf/contracts';
import { createDecoder, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding';
import { createEncoder, toUint8Array, writeUint8Array, writeVarUint } from 'lib0/encoding';
import { Doc } from 'yjs';

import type { LiveSyncSource, LiveSyncState, LiveParticipant } from '../editor-module.js';
import { dueViewerRenewal } from '../../viewer-session.js';
import { createLiveSaveTracker } from './save-progress.js';

const EPOCH_CHANGED = 4001;
const INITIAL_DELAY = 500;
const MAX_DELAY = 15_000;
const MAX_EPOCH_RETRIES = 5;
const EPOCH_STABILITY_MS = 30_000;
const SAVE_ACK_TIMEOUT_MS = 15_000;
// Edits and carets each send one frame per window, which stays under the server's 32 per second.
const FLUSH_DELAY_MS = 100;
const DISCARDED_EDITS_NOTICE =
  'Some of your last edits were not saved because the artifact was locked or restored. Check the content before you continue.';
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
  | { ticket: string; editable: boolean; epoch: number; saveIds: boolean; retryAfter?: never }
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
  // A share ticket is authorized by the preview cookie, which renewal replaces.
  if (source.kind === 'protected') await dueViewerRenewal();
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
    !/^[\w-]{43}$/u.test(result.ticket) ||
    !('epoch' in result) ||
    typeof result.epoch !== 'number' ||
    !Number.isSafeInteger(result.epoch) ||
    result.epoch < 0
  )
    throw new Error('Invalid live ticket');
  return {
    ticket: result.ticket,
    editable,
    epoch: result.epoch,
    saveIds: response.headers.get(LIVE_YJS_SAVE_IDS_HEADER) === '1',
  };
}

function collaborators(provider: HocuspocusProvider): LiveParticipant[] {
  const peers: LiveParticipant[] = [];
  for (const [id, state] of provider.awareness?.getStates() ?? []) {
    if (id === provider.document.clientID || typeof state.name !== 'string') continue;
    if (state.kind === 'human') peers.push({ id: String(id), kind: 'human', name: state.name });
    if (state.kind === 'agent') {
      peers.push({
        id: String(id),
        kind: 'agent',
        name: state.name,
        status: typeof state.status === 'string' ? state.status : '',
      });
    }
  }
  return peers;
}

function decodeSyncFrame(decoder: ReturnType<typeof createDecoder>) {
  const message = readVarUint(decoder);
  if (message !== SYNC_UPDATE && message !== SYNC_STEP_TWO) return 'other';
  const update = readVarUint8Array(decoder);
  if (update.length === 2 && update[0] === 0 && update[1] === 0) return 'empty';
  return message === SYNC_UPDATE ? 'edit' : 'handshake';
}

function withSaveId(bytes: Uint8Array, saveId: number): Uint8Array {
  const encoder = createEncoder();
  writeUint8Array(encoder, bytes);
  writeVarUint(encoder, LIVE_YJS_SAVE_ID_TRAILER);
  writeVarUint(encoder, saveId);
  return toUint8Array(encoder);
}

export function decodeOutgoingFrame(bytes: Uint8Array) {
  // A keepalive reply has no document address.
  if (bytes.length === 1 && bytes[0] === MessageType.Pong) return 'other';
  try {
    const decoder = createDecoder(bytes);
    readVarString(decoder);
    const type = readVarUint(decoder);
    if (type === MessageType.Awareness) return 'awareness';
    if (type === MessageType.Sync) return decodeSyncFrame(decoder);
    return 'other';
  } catch {
    return 'invalid';
  }
}

interface Session {
  readonly epoch: number;
  readonly editable: boolean;
  readonly provider: AuthFirstProvider;
}

export interface YjsConnectionOptions {
  readonly source: LiveSyncSource;
  readonly artifactId: string;
  readonly edit: boolean;
  onState(state: LiveSyncState): void;
  onDocument(provider: HocuspocusProvider, restored: boolean, editable: boolean): void;
}

export function connectLiveYjs(options: YjsConnectionOptions): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let session: Session | undefined;
  let displayed: Session | undefined;
  let disconnect: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let delay = INITIAL_DELAY;
  let epochCloses = 0;
  let restorePending = false;
  let discardPending = false;
  let lostEdits = false;
  let editNotice: string | undefined;
  const report = (connection: LiveSyncState['connection']) =>
    options.onState({
      connection,
      presence: [],
      save: { editedThrough: lostEdits ? 1 : null, persistedThrough: null },
      permission: 'read-only',
      lostEdits,
      editNotice,
    });

  function retireSession(previous: Session) {
    previous.provider.destroy();
    previous.provider.document.destroy();
  }

  function retry(reason: 'network' | 'epoch' | 'limited', retryAfter?: number) {
    if (signal.aborted) return;
    disconnect?.();
    disconnect = undefined;
    report('offline');
    let wait = delay;
    if (reason === 'epoch') {
      epochCloses += 1;
      if (epochCloses > MAX_EPOCH_RETRIES) return;
      wait = Math.min(INITIAL_DELAY * 2 ** epochCloses, MAX_DELAY) + Math.random() * INITIAL_DELAY;
    } else if (reason === 'limited') {
      wait = retryAfter ?? 60_000;
    } else {
      epochCloses = 0;
      delay = Math.min(delay * 2, MAX_DELAY);
    }
    timeout = setTimeout(() => void connect(), wait);
  }

  async function connect() {
    let result: Awaited<ReturnType<typeof mintYjsTicket>>;
    try {
      result = await mintYjsTicket(options.source, options.artifactId, options.edit, signal);
    } catch {
      retry('network');
      return;
    }
    if (signal.aborted) return;
    if (!result.ticket) {
      if (result.retryAfter !== undefined) retry('limited', result.retryAfter);
      else report('offline');
      return;
    }

    const { ticket, editable, epoch, saveIds } = result;
    if (displayed !== undefined && displayed.epoch !== epoch) {
      restorePending = true;
    }
    const reuse =
      session !== undefined &&
      session.epoch === epoch &&
      !restorePending &&
      !discardPending &&
      session.editable === editable;
    const replay = reuse && lostEdits;
    const address = new URL('/api/v1/live/connect', location.href);
    address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
    const tracker = createLiveSaveTracker(saveIds);
    const queuedEdits = new Set<Uint8Array>();
    let bufferedEdit = false;
    const saveProgress = () => tracker.progress(bufferedEdit || queuedEdits.size > 0);
    let ended = false;
    let readyAt: number | undefined;
    let publishQueued = false;
    let saveDeadline: ReturnType<typeof setTimeout> | undefined;

    function end(reason: 'network' | 'epoch' | 'rejected', notice?: string) {
      if (ended || signal.aborted) return;
      ended = true;
      if (reason === 'rejected') {
        discardPending = true;
        lostEdits = false;
        editNotice = notice || 'The edit could not be applied to the current document.';
      } else lostEdits ||= saveProgress().editedThrough !== null;
      if (reason === 'epoch') {
        restorePending = true;
        if (readyAt !== undefined && Date.now() - readyAt >= EPOCH_STABILITY_MS) epochCloses = 0;
      }
      // Destroy outside the provider's current event dispatch.
      queueMicrotask(() => retry(reason === 'rejected' ? 'network' : reason));
    }

    class TrackedSocket extends HocuspocusProviderWebsocket {
      override send(bytes: Uint8Array): void {
        if (ended) return;
        const frame = decodeOutgoingFrame(bytes);
        if (
          frame === 'invalid' ||
          (!editable && (frame === 'awareness' || frame === 'edit' || frame === 'handshake'))
        )
          return;
        if (frame !== 'edit' && frame !== 'handshake') {
          super.send(bytes);
          return;
        }
        if (frame === 'edit') bufferedEdit = false;
        const edit = frame === 'edit' || replay;
        // Hocuspocus calls send again when it flushes its queue. Assign IDs in wire order.
        if (this.webSocket?.readyState !== WebSocket.OPEN) {
          if (edit) queuedEdits.add(bytes);
          super.send(bytes);
        } else {
          queuedEdits.delete(bytes);
          const id = tracker.sent(edit);
          super.send(saveIds ? withSaveId(bytes, id) : bytes);
        }
        publish();
      }
    }

    const socket = new TrackedSocket({
      url: address.href,
      autoConnect: false,
      maxAttempts: 1,
      timeout: 10_000,
      onMaxAttemptsFailed: () => end('network'),
      onClose({ event }) {
        if (event.code === LIVE_YJS_UPDATE_REJECTED) end('rejected', event.reason);
        else if (event.code === LIVE_WS_MESSAGE_TOO_LARGE)
          end('rejected', LIVE_UPDATE_TOO_LARGE_NOTICE);
        else end(event.code === EPOCH_CHANGED ? 'epoch' : 'network');
      },
    });

    if (reuse && session !== undefined) {
      session.provider.setConfiguration({ token: ticket, websocketProvider: socket });
    } else {
      if (session !== undefined && session !== displayed) retireSession(session);
      session = {
        epoch,
        editable,
        provider: new AuthFirstProvider({
          name: options.artifactId,
          token: ticket,
          document: new Doc(),
          websocketProvider: socket,
          flushDelay: FLUSH_DELAY_MS,
        }),
      };
    }
    const current = session;
    const { provider } = current;
    // The server stamps name and kind on the awareness it broadcasts.
    if (!editable) provider.awareness?.setLocalState(null);

    function publish() {
      if (publishQueued) return;
      publishQueued = true;
      // A caret may update awareness while the editor renders.
      queueMicrotask(() => {
        publishQueued = false;
        if (readyAt === undefined || ended || signal.aborted) return;
        const save = saveProgress();
        if (save.editedThrough !== null)
          saveDeadline ??= setTimeout(() => end('network'), SAVE_ACK_TIMEOUT_MS);
        options.onState({
          connection: 'connected',
          permission: editable ? 'edit' : 'read-only',
          presence: collaborators(provider),
          save,
          lostEdits,
          editNotice,
        });
      });
    }

    const deadline = setTimeout(() => end('network'), 10_000);
    const authenticationFailed = () => end('network');
    function saved({ payload }: { payload: string }) {
      const wasEditing = saveProgress().editedThrough !== null;
      if (ended || !tracker.saved(payload)) return;
      clearTimeout(saveDeadline);
      saveDeadline = undefined;
      // The reply to a sync also arrives here, and it confirms no new work.
      if (wasEditing) editNotice = undefined;
      if (saveProgress().editedThrough === null) lostEdits = false;
      publish();
    }
    function synced({ state }: { state: boolean }) {
      if (!state || readyAt !== undefined || ended) return;
      clearTimeout(deadline);
      readyAt = Date.now();
      delay = INITIAL_DELAY;
      const previous = displayed;
      if (lostEdits && previous !== undefined && previous !== current)
        editNotice = DISCARDED_EDITS_NOTICE;
      if (saveProgress().editedThrough === null) lostEdits = false;
      displayed = current;
      options.onDocument(provider, restorePending, editable);
      restorePending = false;
      discardPending = false;
      if (previous !== undefined && previous !== current) retireSession(previous);
      publish();
    }
    function edited(_update: Uint8Array, origin: unknown) {
      if (origin === provider) return;
      bufferedEdit = true;
      publish();
    }
    if (editable) provider.document.on('update', edited);
    provider.on('synced', synced);
    provider.on('authenticationFailed', authenticationFailed);
    provider.on('awarenessUpdate', publish);
    provider.on('stateless', saved);
    disconnect = () => {
      ended = true;
      clearTimeout(deadline);
      clearTimeout(saveDeadline);
      provider.document.off('update', edited);
      provider.off('synced', synced);
      provider.off('authenticationFailed', authenticationFailed);
      provider.off('awarenessUpdate', publish);
      provider.off('stateless', saved);
      provider.detach();
      provider.onClose();
      socket.destroy();
    };
    provider.attach();
    void socket.connect().catch(() => end('network'));
  }

  report('connecting');
  void connect();
  return () => {
    session?.provider.flushPendingUpdates();
    controller.abort();
    clearTimeout(timeout);
    disconnect?.();
    if (session !== undefined) retireSession(session);
    if (displayed !== undefined && displayed !== session) retireSession(displayed);
  };
}
