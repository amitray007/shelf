import { LIVE_LIMITS, LIVE_XLSX_IMPORT_BYTES } from '@shelf/contracts';
import {
  assertSheetCap,
  initializeSheet,
  setSheetCells,
  sheetCellId,
  type EngineCell,
  type SheetInput,
  sheetColumnLimit,
  sheetRowLimit,
} from '@shelf/core/live/sheets';
import * as Y from 'yjs';

import { evaluateSheet } from './evaluation.js';
import { invalidSheet, sheetError } from './operations.js';

const signedNumber =
  /^[+-][$€]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[%€]?$/iu;
// The engine would drop leading zeros, digits past the fifteenth, or a phone number's plus sign.
const lossyNumber = /^(?:[+-]?0\d[\d.,e%]*$|[+-]?\d{16}|\+\d{8,}$)/iu;

function csvInput(value: string) {
  const literal =
    /^[=']/u.test(value) ||
    (/^[+-]/u.test(value) && !signedNumber.test(value)) ||
    lossyNumber.test(value.trim());
  return literal ? `'${value}` : value;
}

function csvInputs(source: string): EngineCell[] {
  const input = source.replace(/^\uFEFF/u, '');
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/uy;
  const cells: EngineCell[] = [];
  let row = 1;
  let column = 1;
  let offset = 0;
  while (offset < input.length) {
    field.lastIndex = offset;
    const match = field.exec(input);
    if (!match || field.lastIndex <= offset)
      invalidSheet('The CSV contains an invalid quoted field.');
    if (row > sheetRowLimit || column > sheetColumnLimit)
      invalidSheet('The CSV exceeds the sheet dimensions.');
    const value = match[1]?.replaceAll('""', '"') ?? match[2] ?? '';
    if (value.length > 32767) invalidSheet('A CSV cell exceeds 32,767 characters.');
    if (value) {
      assertSheetCap(cells.length + 1);
      cells.push({
        row,
        column,
        input: csvInput(value),
      });
    }
    offset = field.lastIndex;
    if (match[3] === ',') column++;
    else {
      row++;
      column = 1;
    }
  }
  return cells;
}

export async function importSheet(format: 'csv' | 'xlsx', content: string): Promise<Uint8Array> {
  const doc = new Y.Doc();
  try {
    if (format === 'xlsx') {
      if (Buffer.byteLength(content, 'base64') > LIVE_XLSX_IMPORT_BYTES)
        invalidSheet('The compressed XLSX workbook exceeds 10 MiB.');
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(content)) invalidSheet('Supply the XLSX file as base64.');
    }
    const inputs =
      format === 'csv'
        ? csvInputs(content)
        : await evaluateSheet<EngineCell[]>({
            kind: 'import',
            bytes: Buffer.from(content, 'base64'),
          });
    const rows = Math.max(100, ...inputs.map((cell) => cell.row));
    const columns = Math.max(26, ...inputs.map((cell) => cell.column));
    const model = initializeSheet(doc, rows, columns);
    const rowIds = model.rows.toArray();
    const columnIds = model.columns.toArray();
    const changes = new Map<string, SheetInput>();
    for (const { row, column, ...value } of inputs) {
      const r = rowIds[row - 1];
      const c = columnIds[column - 1];
      if (r && c) changes.set(sheetCellId(r, c), value);
    }
    setSheetCells(doc, model, changes);
    const state = Y.encodeStateAsUpdate(doc);
    if (state.byteLength > LIVE_LIMITS.stateBytes)
      invalidSheet('The imported sheet exceeds the state limit.');
    return state;
  } catch (error) {
    return sheetError(error);
  } finally {
    doc.destroy();
  }
}
