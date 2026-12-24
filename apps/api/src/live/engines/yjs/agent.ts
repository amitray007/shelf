import type { LiveAgentPacing } from '../../../server-config.js';
import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type LiveEditOperation, type LiveEditOperationKey, ShelfCoreError } from '@shelf/core';
import type { YjsAgentStep } from '@shelf/core/live/yjs';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

import { agentPeerHeaders } from '../agent-peer.js';
import { agentBatchSize, waitForAgentCursor } from '../agent-pacing.js';
import { withDeadline, YjsCommitTimeoutError } from './journal.js';
import { AuthFirstYjsProvider } from './provider.js';
import { EMPTY_YJS_UPDATE, writeYjsUpdate } from './wire.js';

export interface YjsAgentSessionInput extends LiveEditOperationKey {
  requestHash: string;
  name: string;
  status: string;
  /** The authenticated route mints an edit ticket using the gateway's ticket service. */
  mintTicket(): Promise<string>;
  loopbackUrl: string;
  origin: string;
  steps: readonly YjsAgentStep[];
  signal?: AbortSignal;
}

export interface AgentWrite {
  operation: LiveEditOperation;
  steps: readonly YjsAgentStep[];
  progress: number;
  final: boolean;
  saved: ReturnType<typeof Promise.withResolvers<undefined>>;
  done: ReturnType<typeof Promise.withResolvers<LiveEditOperation>>;
}

export interface AgentPeer {
  input: YjsAgentSessionInput;
  write?: AgentWrite | undefined;
  operation?: LiveEditOperation;
}

export interface AgentSessionDependencies {
  peers: Map<string, AgentPeer>;
  beginOperation(input: LiveEditOperationKey & { requestHash: string }): Promise<LiveEditOperation>;
  commitTimeoutMs: number;
  pacing: LiveAgentPacing;
  viewerCount(input: LiveEditOperationKey): number;
}

function loopbackWebsocket(input: YjsAgentSessionInput): HocuspocusProviderWebsocket {
  const url = new URL(input.loopbackUrl);
  if (
    url.protocol !== 'ws:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/api/v1/live/connect'
  )
    throw new Error('The agent peer requires the local Shelf gateway URL.');

  return new HocuspocusProviderWebsocket({
    url: url.href,
    autoConnect: false,
    maxAttempts: 1,
    WebSocketPolyfill: class extends WebSocket {
      constructor(address: string) {
        super(address, { origin: input.origin, headers: agentPeerHeaders });
      }
    },
  });
}

function operationKey(input: YjsAgentSessionInput) {
  const { artifactId, epoch, actorId, idempotencyKey, requestHash } = input;
  return { artifactId, epoch, actorId, idempotencyKey, requestHash };
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function operationConflict(operation: LiveEditOperation): ShelfCoreError {
  return new ShelfCoreError('LIVE_EDIT_CONFLICT', 'The target block changed during the edit.', {
    retryable: false,
    committedProgress: operation.committedProgress,
  });
}

async function edit(
  peer: AgentPeer,
  dependencies: AgentSessionDependencies,
  provider: HocuspocusProvider,
  signal: AbortSignal,
): Promise<LiveEditOperation> {
  const { input } = peer;
  signal.throwIfAborted();
  let operation = await untilAborted(beginOperation(peer, dependencies), signal);
  peer.operation = operation;
  if (operation.status === 'conflict') throw operationConflict(operation);
  if (operation.status === 'complete') return operation;

  const batchSize = agentBatchSize(input.steps.length - operation.committedProgress);
  let leading = true;
  while (operation.committedProgress < input.steps.length) {
    signal.throwIfAborted();
    const paced =
      dependencies.pacing === 'always' ||
      (dependencies.pacing === 'auto' && dependencies.viewerCount(input) > 0);
    const from = operation.committedProgress;
    const to = paced ? Math.min(from + batchSize, input.steps.length) : input.steps.length;
    const steps = input.steps.slice(from, to);
    provider.awareness?.setLocalState({ cursor: steps[0]?.cursor?.(provider.document) });
    if (paced) await waitForAgentCursor(leading, signal);

    leading = false;
    const saved = Promise.withResolvers<undefined>();
    const done = Promise.withResolvers<LiveEditOperation>();
    peer.write = {
      operation,
      steps,
      final: to === input.steps.length,
      progress: to,
      saved,
      done,
    };
    provider.configuration.websocketProvider.send(
      writeYjsUpdate(provider.effectiveName, EMPTY_YJS_UPDATE),
    );
    operation = await untilAborted(done.promise, signal);
    peer.operation = operation;
    if (operation.status === 'conflict') throw operationConflict(operation);
    if (operation.status === 'complete') return operation;
    await untilAborted(saved.promise, signal);
    peer.write = undefined;
  }

  return operation;
}

function beginOperation(peer: AgentPeer, dependencies: AgentSessionDependencies) {
  return withDeadline(
    dependencies.commitTimeoutMs,
    new ShelfCoreError('SERVICE_UNAVAILABLE', 'The agent operation lookup timed out.', {
      retryable: true,
      committedProgress: peer.operation?.committedProgress ?? 0,
    }),
    () => dependencies.beginOperation(operationKey(peer.input)),
  );
}

async function interruptedEdit(
  peer: AgentPeer,
  dependencies: AgentSessionDependencies,
  error: unknown,
): Promise<LiveEditOperation> {
  const { input } = peer;
  let persisted = peer.operation;
  if (persisted !== undefined) {
    try {
      persisted = await beginOperation(peer, dependencies);
    } catch (lookupError) {
      if (!(lookupError instanceof ShelfCoreError && lookupError.retryable)) throw lookupError;
    }
  }
  if (error instanceof YjsCommitTimeoutError)
    throw new YjsCommitTimeoutError(persisted?.committedProgress ?? 0);
  if (persisted?.status === 'complete') return persisted;
  if (persisted?.status === 'conflict') throw operationConflict(persisted);
  if (
    persisted === undefined &&
    error instanceof ShelfCoreError &&
    error.code === 'SERVICE_UNAVAILABLE'
  )
    throw error;
  const cancelled = input.signal?.aborted === true;
  throw new ShelfCoreError(
    cancelled ? 'REQUEST_CANCELLED' : 'SERVICE_UNAVAILABLE',
    cancelled ? 'The agent edit was cancelled.' : 'The agent peer disconnected.',
    {
      retryable: true,
      committedProgress: persisted?.committedProgress ?? 0,
      cause: error,
    },
  );
}

export function createYjsAgentRunner(dependencies: AgentSessionDependencies) {
  const active = new Set<string>();

  return async function runYjsAgentSession(
    input: YjsAgentSessionInput,
  ): Promise<LiveEditOperation> {
    if (input.steps.length === 0 || input.idempotencyKey.trim() === '') {
      throw new Error('Agent edits require steps and an idempotency key.');
    }

    const key = JSON.stringify([input.artifactId, input.actorId, input.idempotencyKey]);
    if (active.has(key))
      throw new ShelfCoreError('SERVICE_UNAVAILABLE', 'This edit is in progress.', {
        retryable: true,
      });
    active.add(key);

    const disconnected = new AbortController();
    const session = AbortSignal.any([
      disconnected.signal,
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);
    const admission = AbortSignal.any([session, AbortSignal.timeout(5_000)]);
    const peer: AgentPeer = { input };
    const document = new Y.Doc();
    let ticket: string | undefined;
    let websocket: HocuspocusProviderWebsocket | undefined;
    let provider: HocuspocusProvider | undefined;
    try {
      ticket = await untilAborted(input.mintTicket(), admission);
      dependencies.peers.set(ticket, peer);
      websocket = loopbackWebsocket(input);
      const synced = Promise.withResolvers<undefined>();
      provider = new AuthFirstYjsProvider({
        websocketProvider: websocket,
        name: input.artifactId,
        token: ticket,
        document,
        onSynced: ({ state }) => {
          if (state) synced.resolve(undefined);
        },
        onStateless: ({ payload }) => {
          if (/^saved: [0-9]+$/u.test(payload)) peer.write?.saved.resolve(undefined);
        },
        onAuthenticationFailed: () =>
          disconnected.abort(new Error('The agent ticket was rejected.')),
        onClose: () => disconnected.abort(new Error('The agent peer disconnected.')),
      });
      provider.attach();
      await untilAborted(websocket.connect(), admission);
      await untilAborted(synced.promise, admission);

      return await edit(peer, dependencies, provider, session);
    } catch (error) {
      if (
        error !== session.reason &&
        error !== admission.reason &&
        !(error instanceof ShelfCoreError && error.retryable)
      )
        throw error;
      return await interruptedEdit(peer, dependencies, error);
    } finally {
      if (ticket !== undefined) dependencies.peers.delete(ticket);
      provider?.destroy();
      websocket?.destroy();
      document.destroy();
      active.delete(key);
    }
  };
}
