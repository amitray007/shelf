import { setTimeout as delay } from 'node:timers/promises';

import { LIVE_LIMITS } from '@shelf/contracts';
import * as Y from 'yjs';

import type { LiveJournalEntry, LiveState } from '../model.js';

export function replayYjsState(
  document: Y.Doc,
  { state, tail }: { state: LiveState; tail: readonly LiveJournalEntry[] },
): void {
  if (state.state.byteLength > 0) Y.applyUpdate(document, state.state);
  for (const entry of tail) Y.applyUpdate(document, entry.update);
}

export function validateYjsUpdate(
  document: Y.Doc,
  update: Uint8Array,
  validate?: (candidate: Y.Doc) => void,
): Uint8Array | undefined {
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(document));
    const updates: Uint8Array[] = [];
    candidate.on('update', (bytes) => updates.push(bytes));
    Y.applyUpdate(candidate, update);
    if (candidate.store.pendingStructs !== null || candidate.store.pendingDs !== null) {
      throw new Error('The Yjs update has missing dependencies.');
    }
    if (Y.encodeStateAsUpdate(candidate).byteLength > LIVE_LIMITS.stateBytes) {
      throw new Error('The live state exceeds 10 MiB.');
    }
    validate?.(candidate);
    return updates.length === 0 ? undefined : Y.mergeUpdates(updates);
  } finally {
    candidate.destroy();
  }
}

/** Each step describes its expected target state, including when resumed after a partial commit. */
export interface YjsAgentStep {
  matches(document: Y.Doc): boolean;
  apply(document: Y.Doc): void;
  cursor?(document: Y.Doc): YjsCursor | undefined;
}

export interface YjsCursor {
  anchor: Y.RelativePosition;
  head: Y.RelativePosition;
}

export function planYjsAgentUpdate(document: Y.Doc, steps: readonly YjsAgentStep[]) {
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(document));
    const updates: Uint8Array[] = [];
    candidate.on('update', (bytes) => updates.push(bytes));
    for (const step of steps) {
      if (!step.matches(candidate)) return { planned: false, update: Y.mergeUpdates([]) };
      step.apply(candidate);
    }
    return { planned: true, update: Y.mergeUpdates(updates) };
  } finally {
    candidate.destroy();
  }
}

export function waitForYjsAgentCursor(signal: AbortSignal): Promise<void> {
  return delay(300, undefined, { signal });
}

export function waitForYjsAgentStep(signal: AbortSignal): Promise<void> {
  return delay(75, undefined, { signal });
}
