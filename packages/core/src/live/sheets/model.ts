import {
  LIVE_PROJECTION_BYTES,
  LIVE_SLOT_NAME_PATTERN,
  LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT,
  type LiveSlotRow,
} from '@shelf/contracts';
import type * as Y from 'yjs';
import { typedSheetInput } from './inputs.js';
import {
  bindFormula,
  formulaProjection,
  mayBeFormula,
  type FormulaReferences,
  type SheetAxes,
} from './references.js';

export { csvSheetInput } from './inputs.js';
export { bindFormula, columnName, type SheetAxes } from './references.js';

export const sheetCellLimit = 20_000;
export const sheetRowLimit = 100_000;
export const sheetColumnLimit = 512;

export interface SheetInput {
  input: string;
  format?: string;
}
interface StoredSheetInput extends SheetInput {
  references?: FormulaReferences;
}

export interface EngineCell extends SheetInput {
  row: number;
  column: number;
}
export interface SheetBinding {
  slot: string;
  rows: string[];
  columns: string[];
  fields: string[];
}

function sheetProjectionBudget() {
  const encoder = new TextEncoder();
  let remaining = LIVE_PROJECTION_BYTES;
  return {
    add(json: string) {
      if (json.length <= remaining) {
        remaining -= encoder.encode(json).byteLength;
        if (remaining >= 0) return;
      }
      throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'The sheet projection exceeds 32 MiB.');
    },
  };
}

export async function projectSheetBindings(
  bindings: readonly [string, SheetBinding][],
  read: (slot: string) => Promise<readonly LiveSlotRow[]>,
): Promise<Map<string, SheetInput>> {
  const bySlot = new Map<string, SheetBinding[]>();
  for (const [, binding] of bindings) {
    const entries = bySlot.get(binding.slot) ?? [];
    entries.push(binding);
    bySlot.set(binding.slot, entries);
  }
  const budget = sheetProjectionBudget();
  const inputs = new Map<string, SheetInput>();
  for (const [slot, ranges] of bySlot) {
    const records = await read(slot);
    for (const { rows, columns, fields } of ranges) {
      for (const [index, row] of rows.entries()) {
        const record = records[index];
        if (!record) break;
        for (const [offset, column] of columns.entries()) {
          const field = fields[offset];
          if (field === undefined || !Object.hasOwn(record, field)) continue;
          const value = record[field];
          if (value === null || value === undefined || value === '') continue;
          // Slot text stays literal even when it starts with a formula marker.
          const input = { input: typeof value === 'string' ? `'${value}` : String(value) };
          const id = sheetCellId(row, column);
          budget.add(`${JSON.stringify([id, input])},`);
          inputs.set(id, input);
        }
      }
    }
  }
  return inputs;
}

export class SheetModelError extends Error {
  readonly code: 'INVALID_REQUEST' | 'LIVE_STATE_TOO_LARGE';

  constructor(code: SheetModelError['code'], message: string) {
    super(message);
    this.code = code;
    this.name = 'SheetModelError';
  }
}

function invalid(message: string): never {
  throw new SheetModelError('INVALID_REQUEST', message);
}

export function assertSheetCap(count: number): void {
  if (count > sheetCellLimit)
    throw new SheetModelError(
      'LIVE_STATE_TOO_LARGE',
      'A sheet can contain at most 20,000 populated cells.',
    );
}

export function sheetCellId(row: string, column: string): string {
  return `${row}:${column}`;
}

export function address(reference: string) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,5})$/iu.exec(reference);
  if (!match?.[1] || !match[2]) return invalid('Supply an A1 cell reference.');
  const column = [...match[1].toUpperCase()].reduce(
    (n, letter) => n * 26 + (letter.codePointAt(0) ?? 0) - 64,
    0,
  );
  return { row: Number(match[2]) - 1, column: column - 1 };
}

export function sheetModel(doc: Y.Doc) {
  return {
    rows: doc.getArray<string>('sheetRows'),
    columns: doc.getArray<string>('sheetColumns'),
    cells: doc.getMap<StoredSheetInput>('sheetCells'),
    bindings: doc.getMap<SheetBinding>('sheetBindings'),
    inserted: doc.getMap<true>('sheetInsertedAxes'),
    widths: doc.getMap<number>('sheetWidths'),
  };
}

export type SheetModel = ReturnType<typeof sheetModel>;

export function initializeSheet(doc: Y.Doc, rows = 100, columns = 26) {
  const model = sheetModel(doc);
  validateAxisInsertion(model, 'rows', 0, rows);
  validateAxisInsertion(model, 'columns', 0, columns);
  doc.transact(() => {
    model.rows.insert(
      0,
      Array.from({ length: rows }, () => crypto.randomUUID()),
    );
    model.columns.insert(
      0,
      Array.from({ length: columns }, () => crypto.randomUUID()),
    );
  });
  return model;
}

function validateAxisInsertion(
  model: SheetModel,
  axis: 'rows' | 'columns',
  at: number,
  count: number,
) {
  const list = model[axis];
  if (!Number.isInteger(at) || at < 0 || at > list.length)
    invalid('The insertion position is outside the sheet.');
  const limit = axis === 'rows' ? sheetRowLimit : sheetColumnLimit;
  if (list.length + count > limit)
    throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'The sheet has too many rows or columns.');
}

export function insertSheetAxis(
  model: SheetModel,
  axis: 'rows' | 'columns',
  at: number,
  ids: string[],
) {
  validateAxisInsertion(model, axis, at, ids.length);
  model[axis].doc?.transact(() => {
    model[axis].insert(at, ids);
    for (const id of ids) model.inserted.set(id, true);
  });
}

export function boundCells(model: SheetModel) {
  const cells = new Map<string, string>();
  for (const { slot, rows, columns } of model.bindings.values())
    for (const row of rows)
      for (const column of columns) {
        const id = sheetCellId(row, column);
        if (cells.has(id)) invalid('Bound ranges cannot overlap.');
        cells.set(id, slot);
        assertSheetCap(cells.size);
      }
  return cells;
}

function validSheetInput(value: SheetInput, stored = false) {
  return (
    value &&
    typeof value.input === 'string' &&
    value.input.length <= 32767 &&
    (value.format === undefined ||
      (typeof value.format === 'string' && value.format.length <= 255)) &&
    Object.keys(value).every(
      (key) => key === 'input' || key === 'format' || (stored && key === 'references'),
    )
  );
}

export function setSheetCells(
  doc: Y.Doc,
  model: SheetModel,
  changes: ReadonlyMap<string, SheetInput>,
  axes = sheetAxes(model),
) {
  const bound = boundCells(model);
  let count = model.cells.size + bound.size;
  for (const [id, value] of changes) {
    if (bound.has(id)) invalid('Bound cells are read-only.');
    if (!validSheetInput(value)) invalid('The cell input or format is invalid.');
    count += Number(value.input !== '') - Number(model.cells.has(id));
  }
  assertSheetCap(count);
  doc.transact(() => {
    for (const [id, value] of changes) {
      if (value.input === '') model.cells.delete(id);
      else {
        const input = typedSheetInput(value.input);
        const references = bindFormula(input, axes);
        model.cells.set(id, { ...value, input, ...(references ? { references } : {}) });
      }
    }
  });
}

/** Writes records from a start cell and adds the rows and columns they need, or changes nothing. */
export function pasteSheetCells(
  doc: Y.Doc,
  model: SheetModel,
  start: { row: number; column: number },
  records: readonly (readonly string[])[],
) {
  const { rows, columns } = sheetAxes(model);
  let width = 0;
  for (const record of records) width = Math.max(width, record.length);
  const newRows = Math.max(0, start.row + records.length - rows.length);
  const newColumns = Math.max(0, start.column + width - columns.length);
  validateAxisInsertion(model, 'rows', rows.length, newRows);
  validateAxisInsertion(model, 'columns', columns.length, newColumns);
  const rowIds = Array.from({ length: newRows }, () => crypto.randomUUID());
  const columnIds = Array.from({ length: newColumns }, () => crypto.randomUUID());
  const axes = { rows: [...rows, ...rowIds], columns: [...columns, ...columnIds] };
  const changes = new Map<string, SheetInput>();
  for (const [r, record] of records.entries())
    for (const [c, input] of record.entries()) {
      const row = axes.rows[start.row + r];
      const column = axes.columns[start.column + c];
      if (row && column) changes.set(sheetCellId(row, column), { input });
    }
  doc.transact(() => {
    setSheetCells(doc, model, changes, axes);
    insertSheetAxis(model, 'rows', rows.length, rowIds);
    insertSheetAxis(model, 'columns', columns.length, columnIds);
  });
}

export function sheetAxes(model: SheetModel): SheetAxes {
  return { rows: model.rows.toArray(), columns: model.columns.toArray() };
}

export function sheetInputs(
  rows: readonly string[],
  columns: readonly string[],
  cells: Iterable<[string, StoredSheetInput]>,
  inserted?: ReadonlyMap<string, true> | Y.Map<true>,
): EngineCell[] {
  const rowIndexes = new Map(rows.map((id, index) => [id, index + 1]));
  const columnIndexes = new Map(columns.map((id, index) => [id, index + 1]));
  // Legacy formulas use the axes in effect before insertion markers were introduced.
  const legacy = {
    rows: inserted?.size ? rows.filter((id) => !inserted.has(id)) : rows,
    columns: inserted?.size ? columns.filter((id) => !inserted.has(id)) : columns,
  };
  const project = formulaProjection({ rows, columns }, legacy);
  const inputs: EngineCell[] = [];
  for (const [id, { input, format, references }] of cells) {
    const [r, c] = id.split(':');
    const row = r === undefined ? undefined : rowIndexes.get(r);
    const column = c === undefined ? undefined : columnIndexes.get(c);
    if (row !== undefined && column !== undefined)
      inputs.push({
        input: project(input, references),
        ...(format === undefined ? {} : { format }),
        row,
        column,
      });
  }
  return inputs.sort((a, b) => a.row - b.row || a.column - b.column);
}

const slotNamePattern = new RegExp(LIVE_SLOT_NAME_PATTERN, 'u');

export function assertSheetSlotBudget(slots: ReadonlySet<string>, previous?: ReadonlySet<string>) {
  if (slots.size <= LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT) return;
  // A legacy sheet above the limit can remove bindings without introducing another slot.
  if (previous !== undefined && [...slots].every((slot) => previous.has(slot))) return;
  throw new SheetModelError(
    'LIVE_STATE_TOO_LARGE',
    `A sheet can bind at most ${LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT} distinct slots. Remove a binding before adding a slot.`,
  );
}

function bindingSlots(
  model: SheetModel,
  axes: { rows: ReadonlySet<string>; columns: ReadonlySet<string> },
): Set<string> {
  const slots = new Set<string>();
  for (const [id, binding] of model.bindings) {
    if (binding === null || typeof binding !== 'object' || Object.keys(binding).length !== 4)
      invalid('The sheet contains an invalid range binding.');
    const { slot, rows, columns, fields } = binding;
    if (
      typeof slot !== 'string' ||
      !slotNamePattern.test(slot) ||
      !Array.isArray(rows) ||
      rows.length === 0 ||
      !rows.every((row) => axes.rows.has(row)) ||
      !Array.isArray(columns) ||
      columns.length === 0 ||
      !columns.every((column) => axes.columns.has(column)) ||
      !Array.isArray(fields) ||
      fields.length !== columns.length ||
      fields.some(
        (field) => typeof field !== 'string' || field.length === 0 || field.length > 128,
      ) ||
      rows[0] === undefined ||
      columns[0] === undefined ||
      id !== sheetCellId(rows[0], columns[0])
    )
      invalid('The sheet contains an invalid range binding.');
    slots.add(slot);
  }
  return slots;
}

function sameBindings(previous: SheetModel['bindings'], next: SheetModel['bindings']) {
  // Concurrent replicas can iterate the same map entries in different orders.
  return (
    previous.size === next.size &&
    [...previous].every(([id, binding]) => JSON.stringify(binding) === JSON.stringify(next.get(id)))
  );
}

export function validateSheetTransition(previous: Y.Doc, candidate: Y.Doc, rawUpdate: boolean) {
  const old = sheetModel(previous);
  const next = sheetModel(candidate);
  const axes = { rows: new Set(next.rows.toArray()), columns: new Set(next.columns.toArray()) };
  for (const axis of ['rows', 'columns'] as const) {
    const limit = axis === 'rows' ? sheetRowLimit : sheetColumnLimit;
    if (next[axis].length > limit)
      throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'The sheet has too many rows or columns.');
    const ordered = next[axis].toArray();
    const prior = old[axis].toArray();
    if (
      axes[axis].size !== ordered.length ||
      ordered.some((id) => typeof id !== 'string' || !/^[\da-f-]{36}$/u.test(id))
    )
      invalid('The sheet contains invalid row or column IDs.');
    const retained = new Set(prior);
    if (JSON.stringify(ordered.filter((id) => retained.has(id))) !== JSON.stringify(prior))
      invalid('Deleting or moving rows and columns is disabled.');
    for (const id of ordered)
      if (next.inserted.has(id) !== (old.inserted.has(id) || !retained.has(id)))
        invalid('The sheet contains an invalid insertion marker.');
  }
  for (const [id, marker] of next.inserted)
    if (marker !== true || (!axes.rows.has(id) && !axes.columns.has(id)))
      invalid('The sheet contains an invalid insertion marker.');
  if (rawUpdate && !sameBindings(old.bindings, next.bindings))
    invalid('Use typed sheet operations to change a bound range.');
  const slots = bindingSlots(next, axes);
  assertSheetSlotBudget(
    slots,
    slots.size > LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT
      ? new Set([...old.bindings.values()].map(({ slot }) => slot))
      : undefined,
  );
  const bound = boundCells(next);
  assertSheetCap(next.cells.size + bound.size);
  for (const [id, value] of next.cells) {
    const [row, column, extra] = id.split(':');
    if (
      !row ||
      !column ||
      extra !== undefined ||
      !axes.rows.has(row) ||
      !axes.columns.has(column) ||
      bound.has(id) ||
      !validSheetInput(value, true) ||
      value.input === ''
    )
      invalid('The sheet contains an invalid input or an edit to a bound cell.');
    if (value.references !== undefined) {
      if (!validReferences(value, axes)) invalid('The sheet contains invalid formula references.');
    } else if (value.input.startsWith('=')) {
      const prior = old.cells.get(id);
      if (
        prior?.references !== undefined ||
        prior?.input !== value.input ||
        prior.format !== value.format
      )
        invalid('A changed formula must include stable references.');
    }
  }
  for (const [column, width] of next.widths)
    if (!axes.columns.has(column) || !Number.isFinite(width) || width < 64 || width > 600)
      invalid('The sheet contains an invalid column width.');
  return slots;
}

function validReferences(
  value: StoredSheetInput,
  axes: { rows: Set<string>; columns: Set<string> },
) {
  const refs = value.references;
  if (!refs || !mayBeFormula(value.input) || Object.keys(refs).length !== 4) return false;
  return (
    validAxisReferences(refs.rows, refs.rowCount, axes.rows, value.input.length) &&
    validAxisReferences(refs.columns, refs.columnCount, axes.columns, value.input.length)
  );
}

function validAxisReferences(links: unknown, count: number, ids: Set<string>, length: number) {
  if (
    !Number.isInteger(count) ||
    count < 0 ||
    count > ids.size ||
    !Array.isArray(links) ||
    links.length > length
  )
    return false;
  const used = new Set<number>();
  for (const entry of links) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [index, id] = entry as [number, string];
    if (!Number.isInteger(index) || index < 0 || index >= count || used.has(index) || !ids.has(id))
      return false;
    used.add(index);
  }
  return true;
}
