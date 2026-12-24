import type { Model } from '@ironcalc/wasm';
import { LIVE_SHEET_RESULT_BYTES, LIVE_XLSX_EXPORT_BYTES } from '@shelf/contracts';

import {
  assertSheetCap,
  type EngineCell,
  sheetColumnLimit,
  SheetModelError,
  sheetRowLimit,
} from './model.js';

export interface SheetEngine {
  load(inputs: readonly EngineCell[]): void;
  setCell(cell: EngineCell): void;
  recalculate(): void;
  readCell(row: number, column: number, escapeCsvText?: boolean): string;
  importXlsx(bytes: Uint8Array): EngineCell[];
  exportXlsx(): Uint8Array;
  dispose(): void;
}

export type SheetWork =
  | { kind: 'evaluate'; inputs: EngineCell[]; escapeCsvText?: boolean }
  | { kind: 'import'; bytes: Uint8Array }
  | { kind: 'export'; inputs: EngineCell[] };

export type SheetWorkResult = string[] | EngineCell[] | Uint8Array;

type Workbook = typeof Model;
type XlsxWorkbook = typeof import('@ironcalc/wasm-xlsx').Model;
const textCellType = 2;

export function ironCalcEngine(Model: Workbook, Xlsx?: XlsxWorkbook): SheetEngine {
  const book = new Model('Sheet', 'en', 'UTC', 'en');
  book.pauseEvaluation();
  function setCell(cell: EngineCell) {
    const { row, column, input, format } = cell;
    book.setUserInput(0, row, column, input);
    if (format)
      book.updateRangeStyle({ sheet: 0, row, column, width: 1, height: 1 }, 'num_fmt', format);
  }
  function literalInput(text: string) {
    if (text.startsWith('=')) return `'${text}`;
    book.setUserInput(0, 1, 1, text);
    const keepsText =
      book.getCellType(0, 1, 1) === textCellType && book.getFormattedCellValue(0, 1, 1) === text;
    return keepsText ? text : `'${text}`;
  }
  function importedCell(imported: InstanceType<XlsxWorkbook>, row: number, column: number) {
    const { num_fmt: format } = imported.getCellStyle(0, row, column).style;
    const general = format.toLowerCase() === 'general';
    // Cell content follows the number format, so read dates and formatted text without it.
    if (!general)
      imported.updateRangeStyle(
        { sheet: 0, row, column, width: 1, height: 1 },
        'num_fmt',
        'general',
      );
    const content = imported.getCellContent(0, row, column);
    const isText =
      imported.getCellType(0, row, column) === textCellType &&
      imported.getFormattedCellValue(0, row, column) === content;
    return {
      row,
      column,
      input: content && isText ? literalInput(content) : content,
      ...(general ? {} : { format }),
    };
  }
  return {
    load(inputs) {
      assertSheetCap(inputs.length);
      for (const cell of inputs) setCell(cell);
    },
    setCell,
    recalculate() {
      book.evaluate();
    },
    readCell(row, column, escapeCsvText) {
      const value = book.getFormattedCellValue(0, row, column);
      return escapeCsvText &&
        /^[=+@-]/u.test(value) &&
        book.getCellType(0, row, column) === textCellType
        ? `'${value}`
        : value;
    },
    importXlsx(bytes) {
      if (!Xlsx) throw new Error('XLSX support is unavailable.');
      const imported = Xlsx.fromXlsx(bytes, 'Sheet', 'en', 'UTC', 'en');
      try {
        if (imported.getWorksheetsProperties().length !== 1)
          throw new Error('Import an XLSX workbook with exactly one worksheet.');
        const inputs: EngineCell[] = [];
        for (let column = 1; column <= 16384; column++) {
          for (const row of imported.getRowsWithData(0, column)) {
            const cell = importedCell(imported, row, column);
            if (!cell.input) continue;
            if (row > sheetRowLimit || column > sheetColumnLimit)
              throw new Error('The workbook exceeds the sheet dimensions.');
            assertSheetCap(inputs.length + 1);
            inputs.push(cell);
          }
        }
        return inputs;
      } finally {
        imported.free();
      }
    },
    exportXlsx() {
      if (!Xlsx) throw new Error('XLSX support is unavailable.');
      const exported = Xlsx.fromBytes(book.toBytes(), 'en');
      try {
        return exported.toXlsx();
      } finally {
        exported.free();
      }
    },
    dispose() {
      book.free();
    },
  };
}

export function runSheetWork(engine: SheetEngine, work: SheetWork): SheetWorkResult {
  try {
    if (work.kind === 'import') return engine.importXlsx(work.bytes);
    engine.load(work.inputs);
    engine.recalculate();
    const encoder = new TextEncoder();
    const values: string[] = [];
    let remaining = LIVE_SHEET_RESULT_BYTES;
    for (const { row, column } of work.inputs) {
      const value = engine.readCell(row, column, work.kind === 'evaluate' && work.escapeCsvText);
      remaining -= encoder.encode(JSON.stringify(value)).byteLength;
      if (remaining < 0)
        throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'Evaluated sheet results exceed 32 MiB.');
      if (work.kind === 'evaluate') values.push(value);
    }
    if (work.kind === 'evaluate') return values;
    const bytes = engine.exportXlsx();
    if (bytes.byteLength > LIVE_XLSX_EXPORT_BYTES)
      throw new SheetModelError('LIVE_STATE_TOO_LARGE', 'The exported XLSX exceeds 32 MiB.');
    return bytes;
  } finally {
    engine.dispose();
  }
}
