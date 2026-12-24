import { readFile } from 'node:fs/promises';
import {
  type EngineCell,
  initializeSheet,
  pasteSheetCells,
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
import { importSheet } from '../dist/live/sheets/import.js';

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

  it.each(['A', '[', '"a', "'a", 'é.'])(
    'stores long formulas made of %s without blocking',
    (unit) => {
      const doc = new Y.Doc();
      try {
        const model = initializeSheet(doc, 5, 1);
        const input = `=${unit.repeat(32_000 / unit.length)}`;
        const cells = model.rows.map(
          (row) => [sheetCellId(row, model.columns.get(0)), { input }] as const,
        );
        const start = performance.now();
        setSheetCells(doc, model, new Map(cells));
        expect(performance.now() - start).toBeLessThan(1000);
        expect(model.cells.size).toBe(5);
      } finally {
        doc.destroy();
      }
    },
  );

  it('moves only local references among names, strings and other sheets', () => {
    const doc = new Y.Doc();
    try {
      const model = initializeSheet(doc, 5, 3);
      const id = sheetCellId(model.rows.get(0), model.columns.get(2));
      const formula = (row: number, range: string) =>
        `=LOG10(A${row})+A2B+x.A2+Tax_A2+"A2 ""A2"""+Other!A2:A3+'My A2'!A2+Other!rate:A${row}+[A2]+[1]Sheet!A2+Sheet!A${row}+SUM(${range})+A${row}`;
      setSheetCells(doc, model, new Map([[id, { input: formula(2, '2:3') }]]));
      insertSheetAxis(model, 'rows', 1, [crypto.randomUUID()]);
      expect(
        sheetInputs(model.rows.toArray(), model.columns.toArray(), model.cells)[0]?.input,
      ).toBe(formula(3, '3:4'));
    } finally {
      doc.destroy();
    }
  });

  it('moves references in signed formulas and leaves signed numbers alone', async () => {
    const doc = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      const model = initializeSheet(doc, 3, 6);
      const cell = (row: number, column: number) =>
        sheetCellId(model.rows.get(row), model.columns.get(column));
      const inputs = ['=A2', '+A2', '-SUM(A2:A3)', '-5', '+3'];
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
      const next = sheetModel(candidate);
      setSheetCells(
        candidate,
        next,
        new Map([
          [cell(1, 0), { input: '20' }],
          ...inputs.map((input, index) => [cell(0, index + 1), { input }] as const),
        ]),
      );
      expect(() => validateSheetTransition(doc, candidate, true)).not.toThrow();
      expect(next.cells.get(cell(0, 4))).toEqual({ input: '-5' });
      insertSheetAxis(next, 'rows', 1, [crypto.randomUUID()]);
      insertSheetAxis(next, 'columns', 0, [crypto.randomUUID()]);
      // Older releases stored signed text without references and never moved it.
      next.cells.set(cell(2, 1), { input: '+A2' });
      const projected = sheetInputs(
        next.rows.toArray(),
        next.columns.toArray(),
        next.cells,
        next.inserted,
      );
      expect(projected.map(({ input }) => input)).toEqual([
        '=B3',
        '+B3',
        '-SUM(B3:B4)',
        '-5',
        '+3',
        '20',
        '+A2',
      ]);
      expect(await evaluateSheet({ kind: 'evaluate', inputs: projected })).toEqual([
        '20',
        '20',
        '-20',
        '-5',
        '3',
        '20',
        '0',
      ]);
    } finally {
      doc.destroy();
      candidate.destroy();
    }
  });

  it.each([
    ['+1 (555) 123-4567', true],
    ['+15551234567', true],
    ['-5 apples', true],
    ['- bullet', true],
    ['-n/a', true],
    ['-A1 x', true],
    ['-12,34', true],
    ['-', true],
    ['-5', false],
    ['+3', false],
    ['-1,234.50', false],
    ['-1-2', false],
    ['-1234567890123456*2', false],
    ['+A1', false],
    ['--$A$1 * 2%', false],
    ['-(A1 + 2)/B2', false],
    ['-IF(A1>=2,"a, b",Sheet!B2)', false],
    ["+'Other sheet'!A1:B2", false],
    ['-SUM(A:A, 2:3, {1,2}) & "x"', false],
    ['+PI()', false],
  ])('stores the typed value %s as text: %s', (input, literal) => {
    const doc = new Y.Doc();
    try {
      const model = initializeSheet(doc, 1, 1);
      const id = sheetCellId(model.rows.get(0), model.columns.get(0));
      setSheetCells(doc, model, new Map([[id, { input }]]));
      expect(model.cells.get(id)?.input).toBe(literal ? `'${input}` : input);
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

  it('grows the sheet for a paste, or refuses it and changes nothing', () => {
    const doc = new Y.Doc();
    const candidate = new Y.Doc();
    try {
      initializeSheet(doc, 2, 2);
      Y.applyUpdate(candidate, Y.encodeStateAsUpdate(doc));
      const model = sheetModel(candidate);
      pasteSheetCells(candidate, model, { row: 1, column: 1 }, [['1', '=B4'], ['2'], ['3']]);
      expect(() => validateSheetTransition(doc, candidate, true)).not.toThrow();
      expect(
        sheetInputs(model.rows.toArray(), model.columns.toArray(), model.cells, model.inserted),
      ).toEqual([
        { row: 2, column: 2, input: '1' },
        { row: 2, column: 3, input: '=B4' },
        { row: 3, column: 2, input: '2' },
        { row: 4, column: 2, input: '3' },
      ]);

      const before = Y.encodeStateAsUpdate(candidate);
      for (const records of [
        Array.from({ length: 100_000 }, () => ['']),
        [Array.from({ length: 512 }, () => '')],
        Array.from({ length: 20_001 }, () => ['1']),
      ])
        expect(() => pasteSheetCells(candidate, model, { row: 1, column: 1 }, records)).toThrow(
          expect.objectContaining({ code: 'LIVE_STATE_TOO_LARGE' }),
        );
      expect(Y.encodeStateAsUpdate(candidate)).toEqual(before);
    } finally {
      doc.destroy();
      candidate.destroy();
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

  it('imports XLSX dates, times and text without changing their values', async () => {
    const bytes = await readFile(new URL('fixtures/typed-cells.xlsx', import.meta.url));
    const inputs = await evaluateSheet<EngineCell[]>({ kind: 'import', bytes });
    expect(inputs.map(({ input, format }) => [input, format])).toEqual([
      ['45296', 'dd/mm/yyyy'],
      ['45296', 'dd.mm.yyyy'],
      ['45296.5625', 'yyyy-mm-dd hh:mm'],
      ['45296', 'mmm-yy'],
      ['1.5', '[h]:mm'],
      ["'00123", undefined],
      ["'00124", '@'],
      ["'12345678901234567890", undefined],
      ["'=1+1", undefined],
      ["'+1 (555) 123-4567", undefined],
      ["'-n/a", undefined],
      ["''quoted", undefined],
      ["'1/5/2024", undefined],
      ['plain text', undefined],
      ['=A1+1', undefined],
      ['="a"&"b"', undefined],
      ['1234.5', '#,##0.00'],
      ['-5', undefined],
      ['TRUE', undefined],
    ]);
    expect(await evaluateSheet({ kind: 'evaluate', inputs })).toEqual([
      '05/01/2024',
      '05.01.2024',
      '2024-01-05 13:30',
      'Jan-24',
      '36:00',
      '00123',
      '00124',
      '12345678901234567890',
      '=1+1',
      '+1 (555) 123-4567',
      '-n/a',
      "'quoted",
      '1/5/2024',
      'plain text',
      '06/01/2024',
      'ab',
      '1,234.50',
      '-5',
      'TRUE',
    ]);
    const exported = await evaluateSheet<Uint8Array>({ kind: 'export', inputs });
    expect(await evaluateSheet({ kind: 'import', bytes: exported })).toEqual(
      inputs.map((cell) => (cell.input === '=A1+1' ? { ...cell, format: 'dd/mm/yyyy' } : cell)),
    );
  });

  it.each([
    ['+1 (555) 123-4567', '+1 (555) 123-4567', "'"],
    ['+15551234567', '+15551234567', "'"],
    ['-n/a', '-n/a', "'"],
    ['- bullet', '- bullet', "'"],
    ['-5 apples', '-5 apples', "'"],
    ['00123', '00123', "'"],
    ['12345678901234567890', '12345678901234567890', "'"],
    ['=1+1', '=1+1', "'"],
    ['12', '12', ''],
    ['-5', '-5', ''],
    ['+3', '3', ''],
    ['1.5', '1.5', ''],
    ['0.5', '0.5', ''],
    ['1e3', '1.00E+03', ''],
    ['-1e3', '-1.00E+03', ''],
    ['-$1234.50', '-$1,234.50', ''],
    ['01/05/2024', '01/05/2024', ''],
  ])('imports the CSV value %s as %s', async (source, value, prefix) => {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, await importSheet('csv', `${source}\n`));
      const model = sheetModel(doc);
      const inputs = sheetInputs(model.rows.toArray(), model.columns.toArray(), model.cells);
      expect(inputs).toEqual([{ row: 1, column: 1, input: `${prefix}${source}` }]);
      expect(await evaluateSheet({ kind: 'evaluate', inputs })).toEqual([value]);
    } finally {
      doc.destroy();
    }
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
