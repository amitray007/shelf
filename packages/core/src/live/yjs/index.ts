import { LIVE_LIMITS } from '@shelf/contracts';
import * as Y from 'yjs';

import type { LiveJournalEntry, LiveState } from '../model.js';
import { migrateImageKeys } from './image-bindings.js';

export function replayYjsState(
  document: Y.Doc,
  { state, tail }: { state: LiveState; tail: readonly LiveJournalEntry[] },
): void {
  if (state.state.byteLength > 0) Y.applyUpdate(document, state.state);
  for (const entry of tail) Y.applyUpdate(document, entry.update);
  migrateImageKeys(document);
}

/** Each step describes its expected target state, including when resumed after a partial commit. */
export interface YjsAgentStep {
  /** This step can shrink a legacy document that exceeds the current projection limits. */
  repairsDoc?: boolean;
  matches(document: Y.Doc): boolean;
  apply(document: Y.Doc): void;
  cursor?(document: Y.Doc): YjsCursor | undefined;
}

export interface YjsCursor {
  anchor: Y.RelativePosition;
  head: Y.RelativePosition;
}

const SIZE_CHECK_MARGIN = 1024 * 1024;
// A Yjs v1 inserted struct or deletion range can split two existing structs.
// Budget for their headers, IDs, lengths, and new client or delete-set entries.
const MAX_GROWTH_PER_UPDATE_BYTE = 128;

interface ValidationShadow {
  document: Y.Doc;
  exactBytes: number;
  uncheckedGrowth: number;
}

function applyCandidateEdit(candidate: Y.Doc, edit: Uint8Array | readonly YjsAgentStep[]): boolean {
  if (edit instanceof Uint8Array) {
    Y.applyUpdate(candidate, edit);
  } else {
    for (const step of edit) {
      if (!step.matches(candidate)) return false;
      step.apply(candidate);
    }
  }
  if (candidate.store.pendingStructs !== null || candidate.store.pendingDs !== null) {
    throw new Error('The Yjs update has missing dependencies.');
  }
  return true;
}

function checkShadowSize(shadow: ValidationShadow, updateBytes: number): void {
  shadow.uncheckedGrowth += updateBytes * MAX_GROWTH_PER_UPDATE_BYTE;
  if (
    shadow.uncheckedGrowth < SIZE_CHECK_MARGIN &&
    shadow.exactBytes + shadow.uncheckedGrowth <= LIVE_LIMITS.stateBytes
  )
    return;
  shadow.exactBytes = Y.encodeStateAsUpdate(shadow.document).byteLength;
  shadow.uncheckedGrowth = 0;
  if (shadow.exactBytes > LIVE_LIMITS.stateBytes) {
    throw new Error('The live state exceeds 10 MiB.');
  }
}

/** Stages one room's serialized edits. Reset if the staged bytes do not commit. */
export class YjsUpdateValidator {
  readonly #source: Y.Doc;
  #shadow: ValidationShadow | undefined;

  constructor(source: Y.Doc) {
    this.#source = source;
    source.on('destroy', () => this.reset());
  }

  #loadShadow(): ValidationShadow {
    const document = new Y.Doc();
    Y.applyUpdate(document, Y.encodeStateAsUpdate(this.#source));
    return { document, exactBytes: Y.encodeStateAsUpdate(document).byteLength, uncheckedGrowth: 0 };
  }

  reset(): void {
    this.#shadow?.document.destroy();
    this.#shadow = undefined;
  }

  stage(
    edit: Uint8Array | readonly YjsAgentStep[],
    validate: (candidate: Y.Doc) => void,
  ): { planned: boolean; update: Uint8Array | undefined } {
    const shadow = this.#shadow ?? this.#loadShadow();
    this.#shadow = shadow;
    const candidate = shadow.document;
    const updates: Uint8Array[] = [];
    const capture = (bytes: Uint8Array) => updates.push(bytes);
    candidate.on('update', capture);
    try {
      if (!applyCandidateEdit(candidate, edit)) {
        this.reset();
        return { planned: false, update: undefined };
      }
      const update = updates.length === 0 ? undefined : Y.mergeUpdates(updates);
      const receivedBytes = edit instanceof Uint8Array ? edit.byteLength : 0;
      const updateBytes = Math.max(receivedBytes, update?.byteLength ?? 0);
      checkShadowSize(shadow, updateBytes);
      validate(candidate);
      return { planned: true, update };
    } catch (error) {
      this.reset();
      throw error;
    } finally {
      candidate.off('update', capture);
    }
  }
}
