import {
  initializeSheet,
  insertSheetAxis,
  setSheetCells,
  sheetCellId,
  sheetModel,
  sheetInputs,
  validateSheetTransition,
  type SheetInput,
} from '@shelf/core/live/sheets';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { evaluateSheet } from '../dist/live/sheets/evaluation.js';
import type { LiveRepositories, LiveSettings } from '@shelf/core';
import { createSheetSnapshotSource, readWorkingSheet } from '../src/live/sheets/content.js';

describe('sheet state', () => {
  it('uses one slot read for repeated bindings and applies the aggregate projection limit', async () => {
    const doc = new Y.Doc();
    try {
      const model = initializeSheet(doc, 5, 1);
      const field = `=A1${'a'.repeat(8 * 1024 * 1024 - 4096)}`;
      const readSlotVersion = vi.fn(async () => ({
        artifactId: 'sheet',
        slotName: 'orders',
        actorId: 'owner',
        idempotencyKey: 'slot-version',
        requestHash: 'hash',
        rowCount: 1,
        createdAt: new Date(0),
        version: 1,
        payload: { inlineRows: [{ field }] },
      }));
      const repository = { readSlotVersion };
      const read = vi.fn();
      const settings: LiveSettings = {
        artifactId: 'sheet',
        liveType: 'sheet',
        epoch: 1,
        editMode: 'open',
        engineVersion: 'test',
      };
      const state = () => ({
        artifactId: 'sheet',
        epoch: 1,
        state: Y.encodeStateAsUpdate(doc),
        updatedAt: new Date(0),
        committedSequence: 0,
        compactedThroughSequence: 0,
      });
      const withSlotRead: LiveRepositories['withSlotRead'] = async (select, consume) =>
        consume(
          await select({
            ...repository,
            getSettings: vi.fn(),
            getSlot: vi.fn(),
            readState: async () => ({ state: state(), tail: [] }),
          }),
        );
      const project = () =>
        readWorkingSheet(
          { repositories: { withSlotRead }, contentReader: { read } },
          settings,
          new AbortController().signal,
        );
      const column = model.columns.get(0);
      const bind = (index: number) => {
        const row = model.rows.get(index);
        model.bindings.set(sheetCellId(row, column), {
          slot: 'orders',
          rows: [row],
          columns: [column],
          fields: ['field'],
        });
      };
      for (let index = 0; index < 4; index++) bind(index);
      const projected = await project();
      expect(projected.cells).toHaveLength(4);
      expect(projected.cells[3]?.input.slice(0, 4)).toBe("'=A1");
      expect(readSlotVersion).toHaveBeenCalledOnce();
      bind(4);
      await expect(project().then(() => undefined)).rejects.toMatchObject({
        code: 'LIVE_STATE_TOO_LARGE',
        message: expect.stringContaining('32 MiB'),
      });
      const snapshot = await createSheetSnapshotSource().snapshot({
        slots: repository,
        settings,
        state: state(),
        sequence: 0,
        tail: [],
      });
      expect(snapshot.content.byteLength).toBeLessThan(4096);
      expect(snapshot.slots).toEqual([{ slotName: 'orders', version: 1 }]);
      expect(read).not.toHaveBeenCalled();
    } finally {
      doc.destroy();
    }
  });

  it('escapes text values in CSV, including a formula that returns text', async () => {
    const inputs = ["'=Total", "'+Credit", "'-42", '@Notes', '="-10"', '-42'].map(
      (input, index) => ({ input, row: 1, column: index + 1 }),
    );
    await expect(evaluateSheet({ kind: 'evaluate', inputs, escapeCsvText: true })).resolves.toEqual(
      ["'=Total", "'+Credit", "'-42", "'@Notes", "'-10", '-42'],
    );
    await expect(evaluateSheet({ kind: 'evaluate', inputs })).resolves.toEqual([
      '=Total',
      '+Credit',
      '-42',
      '@Notes',
      '-10',
      '-42',
    ]);
  });

  it.each(['evaluate', 'export'] as const)(
    'rejects cumulative formula output before returning %s results',
    async (kind) => {
      const input = '=REPT("x",32767)';
      await expect(
        evaluateSheet({ kind: 'evaluate', inputs: [{ row: 1, column: 1, input }] }),
      ).resolves.toEqual(['x'.repeat(32767)]);
      const inputs = Array.from({ length: 1025 }, (_, index) => ({
        row: (index % 1000) + 1,
        column: Math.floor(index / 1000) + 1,
        input,
      }));
      await expect(evaluateSheet({ kind, inputs })).rejects.toMatchObject({
        code: 'LIVE_STATE_TOO_LARGE',
        message: 'Evaluated sheet results exceed 32 MiB.',
      });
    },
    15_000,
  );

  it('limits distinct bound slots and lets a legacy sheet remove bindings', () => {
    const previous = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      const current = initializeSheet(previous, 1000, 2);
      for (let index = 0; index < 997; index += 1) {
        const row = current.rows.get(index);
        const column = current.columns.get(0);
        current.bindings.set(sheetCellId(row, column), {
          slot: `slot-${index}`,
          rows: [row],
          columns: [column],
          fields: ['value'],
        });
      }
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(previous));
      const next = sheetModel(candidate);
      const row = next.rows.get(997);
      const column = next.columns.get(0);
      const id = sheetCellId(row, column);
      next.bindings.set(id, { slot: 'slot-0', rows: [row], columns: [column], fields: ['value'] });
      expect(() => validateSheetTransition(previous, candidate, false)).not.toThrow();
      next.bindings.set(id, {
        slot: 'overflow',
        rows: [row],
        columns: [column],
        fields: ['value'],
      });
      expect(() => validateSheetTransition(previous, candidate, false)).toThrow(
        expect.objectContaining({ code: 'LIVE_STATE_TOO_LARGE' }),
      );
      Y.applyUpdate(previous, Y.encodeStateAsUpdate(candidate));
      next.bindings.delete(id);
      expect(() => validateSheetTransition(previous, candidate, false)).not.toThrow();
    } finally {
      previous.destroy();
      candidate.destroy();
    }
  });

  it('accepts a browser edit when replicas order the same bindings differently', () => {
    const empty = new Y.Doc();
    const previous = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      const model = initializeSheet(empty, 4, 1);
      const column = model.columns.get(0);
      const updates = [0, 1, 2].map((index) => {
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(empty));
        const row = model.rows.get(index);
        sheetModel(peer).bindings.set(sheetCellId(row, column), {
          slot: `slot-${index}`,
          rows: [row],
          columns: [column],
          fields: ['value'],
        });
        const update = Y.encodeStateAsUpdate(peer);
        peer.destroy();
        return update;
      });
      for (const update of updates) Y.applyUpdate(previous, update);
      for (const update of updates.toReversed()) Y.applyUpdate(candidate, update);
      const next = sheetModel(candidate);
      expect([...next.bindings.keys()]).not.toEqual([...sheetModel(previous).bindings.keys()]);
      setSheetCells(
        candidate,
        next,
        new Map([[sheetCellId(model.rows.get(3), column), { input: '7' }]]),
      );
      expect(() => validateSheetTransition(previous, candidate, true)).not.toThrow();

      const id = sheetCellId(model.rows.get(0), column);
      const binding = next.bindings.get(id);
      next.bindings.set(id, { ...binding, slot: 'other' });
      expect(() => validateSheetTransition(previous, candidate, true)).toThrow(
        'Use typed sheet operations to change a bound range.',
      );
      next.bindings.delete(id);
      expect(() => validateSheetTransition(previous, candidate, true)).toThrow(
        'Use typed sheet operations to change a bound range.',
      );
    } finally {
      empty.destroy();
      previous.destroy();
      candidate.destroy();
    }
  });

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
      expect(
        sheetInputs(first.rows.toArray(), first.columns.toArray(), first.cells),
      ).toContainEqual({
        input: '=A4+5',
        row: 3,
        column: 2,
      });
      expect(second.cells.get(a)).toEqual({ input: '11' });
    } finally {
      left.destroy();
      right.destroy();
    }
  });

  it.each([
    [0, '=SUM(Sheet!$A$3:A4)+LEN("A2")'],
    [2, '=SUM(Sheet!$A$2:A4)+LEN("A2")'],
    [3, '=SUM(Sheet!$A$2:A3)+LEN("A2")'],
  ])('keeps range endpoints after inserting at row index %i', (at, input) => {
    const doc = new Y.Doc();
    try {
      const model = initializeSheet(doc, 5, 2);
      const id = sheetCellId(model.rows.get(0), model.columns.get(1));
      setSheetCells(doc, model, new Map([[id, { input: '=SUM(Sheet!$A$2:A3)+LEN("A2")' }]]));
      insertSheetAxis(model, 'rows', at, [crypto.randomUUID()]);
      expect(
        sheetInputs(model.rows.toArray(), model.columns.toArray(), model.cells)[0]?.input,
      ).toBe(input);
    } finally {
      doc.destroy();
    }
  });

  it('projects a concurrent formula edit on both replicas and exports the moved references', async () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    try {
      const first = initializeSheet(left, 4, 3);
      const id = sheetCellId(first.rows.get(0), first.columns.get(2));
      const a1 = sheetCellId(first.rows.get(0), first.columns.get(0));
      const a2 = sheetCellId(first.rows.get(1), first.columns.get(0));
      setSheetCells(
        left,
        first,
        new Map([
          [id, { input: '=A1' }],
          [a1, { input: '4' }],
          [a2, { input: '5' }],
        ]),
      );
      Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
      const second = sheetModel(right);
      insertSheetAxis(first, 'rows', 1, [crypto.randomUUID()]);
      insertSheetAxis(first, 'columns', 0, [crypto.randomUUID()]);
      setSheetCells(right, second, new Map([[id, { input: '=SUM($A$1:A2)*2' }]]));
      const rightState = Y.encodeStateAsUpdate(right);
      Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
      Y.applyUpdate(left, rightState);
      const project = (model: typeof first) =>
        sheetInputs(model.rows.toArray(), model.columns.toArray(), model.cells, model.inserted);
      const inputs = project(first);
      expect(project(second)).toEqual(inputs);
      const expected = { row: 1, column: 4, input: '=SUM($B$1:B3)*2' };
      expect(inputs).toContainEqual(expected);
      expect(await evaluateSheet({ kind: 'evaluate', inputs })).toEqual(['4', '18', '5']);
      const bytes = await evaluateSheet<Uint8Array>({ kind: 'export', inputs });
      expect(await evaluateSheet({ kind: 'import', bytes })).toContainEqual(expected);
    } finally {
      left.destroy();
      right.destroy();
    }
  });

  it('keeps legacy formulas anchored to the axes present before the upgrade', () => {
    const doc = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      const model = initializeSheet(doc, 3, 2);
      const id = sheetCellId(model.rows.get(0), model.columns.get(1));
      model.cells.set(id, { input: '=A1+SUM(A:A)+SUM(2:3)' });
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
      const next = sheetModel(candidate);
      insertSheetAxis(next, 'rows', 0, [crypto.randomUUID()]);
      insertSheetAxis(next, 'columns', 0, [crypto.randomUUID()]);
      validateSheetTransition(doc, candidate, true);
      expect(
        sheetInputs(next.rows.toArray(), next.columns.toArray(), next.cells, next.inserted),
      ).toEqual([{ row: 2, column: 3, input: '=B2+SUM(B:B)+SUM(3:4)' }]);
    } finally {
      doc.destroy();
      candidate.destroy();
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
  it('serves concurrent reads in FIFO order and rejects a full queue', async () => {
    const completed: number[] = [];
    const read = (index: number) =>
      evaluateSheet({
        kind: 'evaluate',
        inputs: [{ row: 1, column: 1, input: String(index) }],
      }).then((value) => {
        completed.push(index);
        return value;
      });
    const jobs = [read(1), read(2), read(3)];
    await expect(read(4)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
    await expect(Promise.all(jobs)).resolves.toEqual([['1'], ['2'], ['3']]);
    expect(completed).toEqual([1, 2, 3]);
    await expect(read(5)).resolves.toEqual(['5']);
  });

  it('rejects a ZIP entry advertising an oversized expansion before import', async () => {
    const file = Buffer.from(
      await evaluateSheet<Uint8Array>({
        kind: 'export',
        inputs: [{ row: 1, column: 1, input: '1' }],
      }),
    );
    const centralDirectory = file.readUInt32LE(file.length - 6);
    expect(file.readUInt32LE(centralDirectory)).toBe(0x02014b50);
    file.writeUInt32LE(60 * 1024 * 1024, centralDirectory + 24);
    await expect(evaluateSheet({ kind: 'import', bytes: file })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: expect.stringContaining('exceeds 16 MiB expanded'),
    });
  });

  it('rejects workbook data beyond the sheet dimensions', async () => {
    const bytes = await evaluateSheet<Uint8Array>({
      kind: 'export',
      inputs: [{ row: 100_001, column: 1, input: '1' }],
    });
    await expect(evaluateSheet({ kind: 'import', bytes })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      message: expect.stringContaining('exceeds the sheet dimensions'),
    });
  });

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
