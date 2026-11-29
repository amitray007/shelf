import { createHash } from 'node:crypto';
import type { LiveBoardOperation } from '@shelf/contracts';
import {
  InMemorySyncStorage,
  type RoomSnapshot,
  type TLSyncStorageTransaction,
} from '@tldraw/sync-core';
import { isShape, type TLRecord, type TLShape } from '@tldraw/tlschema';

import { boardConflict, createBoardIndex, shapeId, stageOperations } from './operations.js';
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

function stageBoardAgentStep(
  tx: Transaction,
  step: BoardAgentStep,
  index: ReturnType<typeof createBoardIndex>,
  plannedIndex?: TLShape['index'],
) {
  const operation = 'operation' in step ? step.operation : undefined;
  const shape = operation?.op === 'updateShapes' ? operation.shapes[0] : undefined;
  const reordered =
    shape !== undefined && ('index' in shape.shape || 'parentId' in shape.shape)
      ? shapeId(shape.shapeId)
      : undefined;
  const created = operation?.op === 'createShapes' ? operation.shapes[0] : undefined;
  const previous = reordered === undefined ? undefined : tx.get(reordered);
  const reparented =
    shape?.shape.index === undefined &&
    shape?.shape.parentId !== undefined &&
    isShape(previous) &&
    shape.shape.parentId !== previous.parentId;
  const autoIndexed =
    operation?.op === 'connect'
      ? shapeId(operation.connectorId)
      : created !== undefined && created.shape.index === undefined
        ? shapeId(created.shapeId)
        : reparented
          ? reordered
          : undefined;
  let allocatedIndex: TLShape['index'] | undefined;
  const targets = new Map<string, unknown>();
  function observe(id: string): TLRecord | undefined {
    const record = tx.get(id);
    if (id.startsWith('shape:') && !targets.has(id)) {
      // Appending a new sibling changes the chosen index of an agent-created shape.
      targets.set(
        id,
        isShape(record) ? (id === reordered ? record : { ...record, index: undefined }) : null,
      );
    }
    return record;
  }
  const replay = stageOperations(
    {
      get: observe,
      set(id, record) {
        observe(id);
        tx.set(id, record);
        if (id === autoIndexed && isShape(record)) allocatedIndex = record.index;
      },
      delete(id) {
        observe(id);
        tx.delete(id);
      },
      values: tx.values.bind(tx),
    },
    boardStepOperation(tx, step),
    { index, ...(plannedIndex === undefined ? {} : { plannedIndex }) },
  );
  if ('deleteShape' in step) observe(shapeId(step.deleteShape));
  const hash = createHash('sha256')
    .update(JSON.stringify(canonicalJson(Object.fromEntries(targets))))
    .digest('hex');
  return { hash, allocatedIndex, replay };
}

export function planBoardAgentSteps(snapshot: RoomSnapshot, steps: readonly BoardAgentStep[]) {
  const staging = new InMemorySyncStorage<TLRecord>({ snapshot });
  return staging.transaction((tx) => {
    const index = createBoardIndex(tx);
    return steps.map((step) => {
      const { hash, allocatedIndex } = stageBoardAgentStep(tx, step, index);
      // Preserve the planned allocation when still free so a later reorder can compare it.
      return allocatedIndex === undefined ? hash : `${hash}:${allocatedIndex}`;
    });
  }).result;
}

export function stageBoardAgentBatch(
  storage: InMemorySyncStorage<TLRecord>,
  steps: readonly BoardAgentStep[],
  plan: readonly string[] | undefined,
) {
  return storage.transaction((tx) => {
    const index = createBoardIndex(tx);
    const replays = steps.map((step, stepIndex) => {
      const [expected, indexHint] = plan?.[stepIndex]?.split(':') ?? [];
      const { hash, replay } = stageBoardAgentStep(
        tx,
        step,
        index,
        indexHint as TLShape['index'] | undefined,
      );
      if (hash !== expected) throw boardConflict('The board target changed during the edit.');
      return replay;
    });
    return (target: Parameters<ReturnType<typeof stageOperations>>[0]) => {
      for (const replay of replays) replay(target);
    };
  });
}
