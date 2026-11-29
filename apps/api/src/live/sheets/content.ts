import {
  assertLiveSnapshotLimits,
  type ContentReader,
  type LiveRepositories,
  type LiveSnapshotSource,
} from '@shelf/core';
import { replayYjsState } from '@shelf/core/live/yjs';
import {
  initializeSheet,
  projectSheetBindings,
  sheetInputs,
  sheetModel,
} from '@shelf/core/live/sheets';
import * as Y from 'yjs';
import { readSlotRows } from '../slots.js';
import { sheetError } from './operations.js';

export function emptySheetState() {
  const doc = new Y.Doc();
  try {
    initializeSheet(doc);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

type SheetModel = ReturnType<typeof sheetModel>;
interface SheetSlots {
  repositories: Pick<LiveRepositories, 'readSlotVersion'>;
  contentReader: ContentReader;
}

function sheetBindings(model: SheetModel) {
  return [...model.bindings.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function sheetProjection(model: SheetModel) {
  return {
    rows: model.rows.toArray(),
    columns: model.columns.toArray(),
    bindings: sheetBindings(model),
    widths: [...model.widths.entries()].sort(([a], [b]) => a.localeCompare(b)),
  };
}

async function readBindings(
  bindings: ReturnType<typeof sheetBindings>,
  artifactId: string,
  options: SheetSlots,
  signal = new AbortController().signal,
) {
  const slots: { slotName: string; version: number }[] = [];
  const overrides = await projectSheetBindings(bindings, async (slotName) => {
    signal.throwIfAborted();
    const latest = await options.repositories.readSlotVersion({ artifactId, slotName });
    if (!latest) return [];
    slots.push({ slotName, version: latest.version });
    return readSlotRows(latest, options, signal);
  }).catch(sheetError);
  return { slots, overrides: [...overrides] };
}

export async function projectSheet(doc: Y.Doc, artifactId: string, options: SheetSlots) {
  const model = sheetModel(doc);
  const projection = sheetProjection(model);
  const { slots, overrides } = await readBindings(projection.bindings, artifactId, options);
  return {
    ...projection,
    cells: sheetInputs(
      projection.rows,
      projection.columns,
      [...model.cells, ...overrides],
      model.inserted,
    ),
    slots,
  };
}

export function createSheetSnapshotSource(): LiveSnapshotSource {
  return {
    async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
      const doc = new Y.Doc();
      try {
        replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
        const model = sheetModel(doc);
        const projection = sheetProjection(model);
        const { rows, columns, bindings } = projection;
        const cells = sheetInputs(rows, columns, model.cells, model.inserted);
        const slots: { slotName: string; version: number }[] = [];
        if (slotReader !== undefined) {
          for (const slotName of new Set(bindings.map(([, binding]) => binding.slot))) {
            const version = await slotReader.readSlotVersion({
              artifactId: settings.artifactId,
              slotName,
            });
            if (version === undefined) continue;
            slots.push({ slotName, version: version.version });
            assertLiveSnapshotLimits(0, slots.length);
          }
        }
        return {
          state: Y.encodeStateAsUpdate(doc),
          content: Buffer.from(JSON.stringify({ ...projection, cells, bindingValues: 'slots' })),
          slots,
          assets: [],
        };
      } finally {
        doc.destroy();
      }
    },
  };
}

export function sheetCsv(cells: readonly { row: number; column: number; value: string }[]): string {
  const lastRow = Math.max(0, ...cells.map((cell) => cell.row));
  const lastColumn = Math.max(0, ...cells.map((cell) => cell.column));
  if (lastRow * lastColumn > 1_000_000)
    throw new Error('The used range is too large for CSV. Export XLSX instead.');
  const rows = new Map<number, Map<number, string>>();
  for (const cell of cells) {
    const row = rows.get(cell.row) ?? new Map<number, string>();
    row.set(cell.column, cell.value);
    rows.set(cell.row, row);
  }
  const records: string[] = [];
  for (let row = 1; row <= lastRow; row++) {
    const fields: string[] = [];
    for (let column = 1; column <= lastColumn; column++) {
      const value = rows.get(row)?.get(column) ?? '';
      fields.push(/[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
    }
    records.push(fields.join(','));
  }
  return records.length ? `${records.join('\r\n')}\r\n` : '';
}

export async function readSheetBindings(
  options: {
    repositories: Pick<LiveRepositories, 'withSlotRead'>;
    contentReader: ContentReader;
  },
  artifactId: string,
  epoch: number,
  signal: AbortSignal = new AbortController().signal,
) {
  return options.repositories.withSlotRead(
    async (snapshot) => {
      const settings = await snapshot.getSettings(artifactId);
      if (settings?.liveType !== 'sheet' || settings.epoch !== epoch) return undefined;
      const committed = await snapshot.readState(artifactId);
      if (committed?.state.epoch !== epoch) return undefined;
      const doc = new Y.Doc();
      try {
        replayYjsState(doc, committed);
        const { overrides } = await readBindings(
          sheetBindings(sheetModel(doc)),
          artifactId,
          { ...options, repositories: snapshot },
          signal,
        );
        return overrides;
      } finally {
        doc.destroy();
      }
    },
    async (cells) => cells,
  );
}
