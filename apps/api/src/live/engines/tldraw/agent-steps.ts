import { createHash } from 'node:crypto';
import type { LiveBoardOperation } from '@shelf/contracts';
import {
  InMemorySyncStorage,
  type RoomSnapshot,
  type TLSyncStorageTransaction,
} from '@tldraw/sync-core';
import { isShape, type TLRecord } from '@tldraw/tlschema';

import { boardConflict, shapeId, stageOperations } from './operations.js';
import { canonicalJson } from './snapshot.js';

type Transaction = TLSyncStorageTransaction<TLRecord>;

export type BoardAgentStep = { operationIndex: number } & (
  | { operation: LiveBoardOperation }
  | { deleteShape: string; validateTargets?: readonly string[] }
);

export function boardAgentSteps(operations: readonly LiveBoardOperation[]): BoardAgentStep[] {
  const steps: BoardAgentStep[] = [];
  for (const [operationIndex, operation] of operations.entries()) {
    if (operation.op === 'createShapes' || operation.op === 'updateShapes') {
      for (const shape of operation.shapes)
        steps.push({ operationIndex, operation: { op: operation.op, shapes: [shape] } });
    } else if (operation.op === 'deleteShapes') {
      for (const [index, id] of operation.shapeIds.entries()) {
        steps.push({
          operationIndex,
          deleteShape: id,
          ...(index === 0 ? { validateTargets: operation.shapeIds } : {}),
        });
      }
    } else {
      steps.push({ operationIndex, operation });
    }
  }
  return steps;
}

export function boardStepOperation(
  tx: Pick<Transaction, 'get'>,
  step: BoardAgentStep,
): LiveBoardOperation[] {
  if ('operation' in step) return [step.operation];
  for (const id of step.validateTargets ?? []) {
    if (!isShape(tx.get(shapeId(id)))) throw boardConflict('A referenced shape does not exist.');
  }
  // An earlier target may already have removed this descendant.
  return tx.get(shapeId(step.deleteShape)) === undefined
    ? []
    : [{ op: 'deleteShapes', shapeIds: [step.deleteShape] }];
}

function stageBoardAgentStep(tx: Transaction, step: BoardAgentStep) {
  const targets = new Map<string, unknown>();
  function observe(id: string): TLRecord | undefined {
    const record = tx.get(id);
    if (id.startsWith('shape:') && !targets.has(id)) {
      // Appending a new sibling changes the chosen index of an agent-created shape.
      targets.set(id, isShape(record) ? { ...record, index: undefined } : null);
    }
    return record;
  }
  const replay = stageOperations(
    {
      get: observe,
      set(id, record) {
        observe(id);
        tx.set(id, record);
      },
      delete(id) {
        observe(id);
        tx.delete(id);
      },
      values: tx.values.bind(tx),
    },
    boardStepOperation(tx, step),
  );
  if ('deleteShape' in step) observe(shapeId(step.deleteShape));
  const hash = createHash('sha256')
    .update(JSON.stringify(canonicalJson(Object.fromEntries(targets))))
    .digest('hex');
  return { hash, replay };
}

export function planBoardAgentSteps(snapshot: RoomSnapshot, steps: readonly BoardAgentStep[]) {
  const staging = new InMemorySyncStorage<TLRecord>({ snapshot });
  return staging.transaction((tx) => steps.map((step) => stageBoardAgentStep(tx, step).hash))
    .result;
}

export function stageBoardAgentBatch(
  storage: InMemorySyncStorage<TLRecord>,
  steps: readonly BoardAgentStep[],
  plan: readonly string[] | undefined,
) {
  return storage.transaction((tx) => {
    const replays = steps.map((step, index) => {
      const { hash, replay } = stageBoardAgentStep(tx, step);
      if (hash !== plan?.[index]) throw boardConflict('The board target changed during the edit.');
      return replay;
    });
    return (target: Parameters<ReturnType<typeof stageOperations>>[0]) => {
      for (const replay of replays) replay(target);
    };
  });
}
