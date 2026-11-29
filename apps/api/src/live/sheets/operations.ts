import { createHash } from 'node:crypto';
import type { LiveEditRequest } from '@shelf/contracts';
import { type LiveSlotRepository, ShelfCoreError } from '@shelf/core';
import {
  address,
  assertSheetCap,
  assertSheetSlotBudget,
  bindFormula,
  boundCells,
  insertSheetAxis,
  setSheetCells,
  sheetAxes,
  sheetCellId,
  sheetModel,
  type SheetInput,
  type SheetModel,
  SheetModelError,
} from '@shelf/core/live/sheets';
import type { YjsAgentStep } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

type Request = Extract<LiveEditRequest, { liveType: 'sheet' }>;
type Operation = Request['operations'][number];
interface Step {
  digest(doc: Y.Doc): string;
  apply: YjsAgentStep['apply'];
  cursor?: NonNullable<YjsAgentStep['cursor']>;
}

export function invalidSheet(message: string): never {
  throw new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

export async function assertDeclaredSheetSlots(
  repository: Pick<LiveSlotRepository, 'findUndeclaredSlot'>,
  artifactId: string,
  names: Iterable<string>,
): Promise<void> {
  const missing = await repository.findUndeclaredSlot(artifactId, [...names]);
  if (missing !== undefined)
    invalidSheet(`Declare the data slot "${missing}" before binding a range.`);
}

export function sheetError(error: unknown): never {
  if (error instanceof SheetModelError)
    throw new ShelfCoreError(error.code, error.message, { retryable: false });
  throw error;
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function cell(model: SheetModel, reference: string) {
  const { row, column } = address(reference);
  const rowId = model.rows.get(row);
  const columnId = model.columns.get(column);
  if (!rowId || !columnId) return invalidSheet('The cell reference is outside the sheet.');
  return { row, column, id: sheetCellId(rowId, columnId) };
}

function cursor(model: SheetModel, row: number, column: number) {
  return {
    anchor: Y.createRelativePositionFromTypeIndex(model.rows, row),
    head: Y.createRelativePositionFromTypeIndex(model.columns, column),
  };
}

function setStep(cells: Extract<Operation, { op: 'setCells' }>['cells']): Step {
  return {
    digest(doc) {
      const model = sheetModel(doc);
      const bound = boundCells(model);
      const axes = sheetAxes(model);
      return hash(
        cells.map(({ cell: ref, input }) => {
          const { id } = cell(model, ref);
          return [id, model.cells.get(id), bound.get(id), bindFormula(input, axes)];
        }),
      );
    },
    apply(doc) {
      const model = sheetModel(doc);
      const changes = new Map<string, SheetInput>();
      for (const { cell: ref, ...input } of cells) changes.set(cell(model, ref).id, input);
      setSheetCells(doc, model, changes);
    },
    cursor(doc) {
      const model = sheetModel(doc);
      if (!cells[0]) return undefined;
      const { row, column } = cell(model, cells[0].cell);
      return cursor(model, row, column);
    },
  };
}

function insertStep(
  operation: Extract<Operation, { op: 'insertRows' | 'insertColumns' }>,
  seed: string,
): Step {
  const ids = Array.from({ length: operation.count }, (_, index) => {
    const hex = hash([seed, index]).slice(0, 32);
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-');
  });
  const axis = operation.op === 'insertRows' ? 'rows' : 'columns';
  const { row, column } = address(operation.before);
  const at = axis === 'rows' ? row : column;
  return {
    digest(doc) {
      return hash(sheetModel(doc)[axis].get(at) ?? null);
    },
    apply(doc) {
      insertSheetAxis(sheetModel(doc), axis, at, ids);
    },
  };
}

function bindingStep(operation: Extract<Operation, { op: 'bindRange' }>): Step {
  const { start, end, slot, fields } = operation;
  function range(model: SheetModel) {
    const first = cell(model, start);
    const last = cell(model, end);
    if (first.row > last.row || last.column - first.column + 1 !== fields.length)
      return invalidSheet('Supply an ordered range and one slot field per column.');
    const rows = model.rows.slice(first.row, last.row + 1);
    const columns = model.columns.slice(first.column, last.column + 1);
    assertSheetCap(rows.length * columns.length);
    const ids = rows.flatMap((row) => columns.map((column) => sheetCellId(row, column)));
    return { rows, columns, ids };
  }
  return {
    digest(doc) {
      const model = sheetModel(doc);
      const { ids } = range(model);
      const bound = boundCells(model);
      return hash(ids.map((id) => [id, model.cells.get(id), bound.get(id)]));
    },
    apply(doc) {
      const model = sheetModel(doc);
      const { rows, columns, ids } = range(model);
      const bound = boundCells(model);
      if (ids.some((id) => model.cells.has(id) || bound.has(id)))
        invalidSheet('A bound range must contain only empty, unbound cells.');
      assertSheetCap(model.cells.size + bound.size + ids.length);
      const slots = new Set([...model.bindings.values()].map((binding) => binding.slot));
      if (!slots.has(slot)) {
        slots.add(slot);
        assertSheetSlotBudget(slots);
      }
      const first = ids[0];
      if (first) model.bindings.set(first, { slot, rows, columns, fields });
    },
  };
}

function unbindStep(start: string): Step {
  return {
    digest(doc) {
      const model = sheetModel(doc);
      const { id } = cell(model, start);
      return hash([id, model.bindings.get(id)]);
    },
    apply(doc) {
      const model = sheetModel(doc);
      const { id } = cell(model, start);
      if (!model.bindings.has(id)) invalidSheet('Supply the first cell of a bound range.');
      model.bindings.delete(id);
    },
  };
}

export function prepareSheetOperations(request: Request, actorId: string) {
  const parsed: Step[] = [];
  const operationEnds: number[] = [];
  for (const operation of request.operations) {
    switch (operation.op) {
      case 'setCells':
        for (let index = 0; index < operation.cells.length; index += 25)
          parsed.push(setStep(operation.cells.slice(index, index + 25)));
        break;
      case 'insertRows':
      case 'insertColumns':
        parsed.push(insertStep(operation, hash([actorId, request.idempotencyKey, parsed.length])));
        break;
      case 'bindRange':
        parsed.push(bindingStep(operation));
        break;
      case 'unbindRange':
        parsed.push(unbindStep(operation.start));
        break;
      case 'deleteRows':
      case 'deleteColumns':
        return invalidSheet('Deleting rows and columns is disabled.');
      default:
        invalidSheet('Unknown sheet operation.');
    }
    operationEnds.push(parsed.length);
  }
  function checked<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      return sheetError(error);
    }
  }
  return {
    requestHash: hash(request),
    completedOperations(committedSteps: number) {
      return operationEnds.filter((end) => end <= committedSteps).length;
    },
    plan(doc: Y.Doc) {
      return checked(() =>
        parsed.map((step) => {
          const digest = step.digest(doc);
          step.apply(doc);
          return digest;
        }),
      );
    },
    steps(plan: readonly string[]): YjsAgentStep[] {
      return parsed.map((step, index) => ({
        ...step,
        matches(doc) {
          try {
            return step.digest(doc) === plan[index];
          } catch (error) {
            if (error instanceof SheetModelError || error instanceof ShelfCoreError) return false;
            throw error;
          }
        },
        apply: (doc) => checked(() => step.apply(doc)),
      }));
    },
  };
}
