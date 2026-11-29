import {
  initializeSheet,
  insertSheetAxis,
  setSheetCells,
  sheetCellId,
  sheetModel,
  validateSheetTransition,
  type SheetInput,
} from '@shelf/core/live/sheets';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { evaluateSheet } from '../dist/live/sheets/evaluation.js';

describe('sheet state', () => {
  it('merges concurrent cell edits and row insertions with independent IDs', () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    try {
      const first = initializeSheet(left, 2, 2);
      Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
      const second = sheetModel(right);
      const row = first.rows.get(0);
      const a = sheetCellId(row, first.columns.get(0));
      const b = sheetCellId(row, first.columns.get(1));
      setSheetCells(left, first, new Map([[a, { input: '11' }]]));
      setSheetCells(right, second, new Map([[b, { input: '=A2+5' }]]));
      insertSheetAxis(first, 'rows', 0, [crypto.randomUUID()]);
      insertSheetAxis(second, 'rows', 0, [crypto.randomUUID()]);
      const rightState = Y.encodeStateAsUpdate(right);
      Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
      Y.applyUpdate(left, rightState);
      expect(first.rows.toArray()).toEqual(second.rows.toArray());
      expect(new Set(first.rows.toArray()).size).toBe(4);
      expect(first.cells.get(b)).toEqual({ input: '=A2+5' });
      expect(second.cells.get(a)).toEqual({ input: '11' });
    } finally {
      left.destroy();
      right.destroy();
    }
  });

  it('rejects the 20,001st cell before applying the change', () => {
    const doc = new Y.Doc();
    try {
      const model = initializeSheet(doc, 101, 200);
      const changes = new Map<string, SheetInput>();
      for (const row of model.rows.slice(0, 100))
        for (const column of model.columns) changes.set(sheetCellId(row, column), { input: '1' });
      setSheetCells(doc, model, changes);
      const extra = sheetCellId(model.rows.get(100), model.columns.get(0));
      expect(() => setSheetCells(doc, model, new Map([[extra, { input: '2' }]]))).toThrow(
        expect.objectContaining({ code: 'LIVE_STATE_TOO_LARGE' }),
      );
      expect(model.cells.size).toBe(20_000);
      expect(model.cells.has(extra)).toBe(false);
    } finally {
      doc.destroy();
    }
  });

  it('rejects axis deletion at the server transition boundary', () => {
    const doc = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      initializeSheet(doc, 2, 2);
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
      sheetModel(candidate).columns.delete(0, 1);
      expect(() => validateSheetTransition(doc, candidate, true)).toThrow(
        'Deleting or moving rows and columns is disabled.',
      );
    } finally {
      doc.destroy();
      candidate.destroy();
    }
  });
});

describe('sheet worker', () => {
  it('computes a diamond with a shared dependency, then round-trips XLSX', async () => {
    const inputs = ['7', '=A1*3', '=A1-4', '=B1+C1'].map((input, index) => ({
      row: 1,
      column: index + 1,
      input,
    }));
    expect(await evaluateSheet({ kind: 'evaluate', inputs })).toEqual(['7', '21', '3', '24']);
    const file = await evaluateSheet<Uint8Array>({ kind: 'export', inputs });
    expect(file.subarray(0, 2)).toEqual(new Uint8Array([80, 75]));
    expect(await evaluateSheet({ kind: 'import', bytes: file })).toEqual(inputs);
  });
});
