import type * as Y from 'yjs';

export const sheetCellLimit = 20_000;
export const sheetRowLimit = 100_000;
export const sheetColumnLimit = 512;

export interface SheetInput {
  input: string;
  format?: string;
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

export function columnName(index: number): string {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    label = String.fromCodePoint(65 + ((n - 1) % 26)) + label;
  return label;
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
    cells: doc.getMap<SheetInput>('sheetCells'),
    bindings: doc.getMap<SheetBinding>('sheetBindings'),
    widths: doc.getMap<number>('sheetWidths'),
  };
}

export type SheetModel = ReturnType<typeof sheetModel>;

export function initializeSheet(doc: Y.Doc, rows = 100, columns = 26) {
  const model = sheetModel(doc);
  insertSheetAxis(
    model,
    'rows',
    0,
    Array.from({ length: rows }, () => crypto.randomUUID()),
  );
  insertSheetAxis(
    model,
    'columns',
    0,
    Array.from({ length: columns }, () => crypto.randomUUID()),
  );
  return model;
}

export function insertSheetAxis(
  model: SheetModel,
  axis: 'rows' | 'columns',
  at: number,
  ids: string[],
) {
  const list = model[axis];
  if (!Number.isInteger(at) || at < 0 || at > list.length)
    invalid('The insertion position is outside the sheet.');
  const limit = axis === 'rows' ? sheetRowLimit : sheetColumnLimit;
  if (list.length + ids.length > limit)
    throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'The sheet has too many rows or columns.');
  list.insert(at, ids);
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

function validSheetInput(value: SheetInput) {
  return (
    value &&
    typeof value.input === 'string' &&
    value.input.length <= 32767 &&
    (value.format === undefined ||
      (typeof value.format === 'string' && value.format.length <= 255)) &&
    Object.keys(value).every((key) => key === 'input' || key === 'format')
  );
}

export function setSheetCells(
  doc: Y.Doc,
  model: SheetModel,
  changes: ReadonlyMap<string, SheetInput>,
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
      else model.cells.set(id, value);
    }
  });
}

export function sheetInputs(
  rows: readonly string[],
  columns: readonly string[],
  cells: Iterable<[string, SheetInput]>,
): EngineCell[] {
  const rowIndexes = new Map(rows.map((id, index) => [id, index + 1]));
  const columnIndexes = new Map(columns.map((id, index) => [id, index + 1]));
  const inputs: EngineCell[] = [];
  for (const [id, input] of cells) {
    const [r, c] = id.split(':');
    const row = r === undefined ? undefined : rowIndexes.get(r);
    const column = c === undefined ? undefined : columnIndexes.get(c);
    if (row !== undefined && column !== undefined) inputs.push({ ...input, row, column });
  }
  return inputs.sort((a, b) => a.row - b.row || a.column - b.column);
}

export function validateSheetTransition(previous: Y.Doc, candidate: Y.Doc, human: boolean) {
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
  }
  if (human && JSON.stringify(old.bindings.toJSON()) !== JSON.stringify(next.bindings.toJSON()))
    invalid('Only an agent operation can change a bound range.');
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
      !validSheetInput(value) ||
      value.input === ''
    )
      invalid('The sheet contains an invalid input or an edit to a bound cell.');
  }
  for (const [column, width] of next.widths)
    if (!axes.columns.has(column) || !Number.isFinite(width) || width < 64 || width > 600)
      invalid('The sheet contains an invalid column width.');
}
