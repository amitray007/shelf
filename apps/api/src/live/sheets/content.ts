import type { LiveSlotRow } from '@shelf/contracts';
import {
  assertLiveSnapshotLimits,
  type ContentReader,
  type LiveRepositories,
  type LiveSnapshotSource,
} from '@shelf/core';
import { replayYjsState } from '@shelf/core/live/yjs';
import {
  initializeSheet,
  sheetCellId,
  sheetInputs,
  sheetModel,
  type SheetInput,
} from '@shelf/core/live/sheets';
import * as Y from 'yjs';
import { readSlotRows } from '../data/routes.js';

export function emptySheetState() {
  const doc = new Y.Doc();
  try {
    initializeSheet(doc);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

export async function projectSheet(
  doc: Y.Doc,
  artifactId: string,
  options?: {
    repositories: Pick<LiveRepositories, 'readSlotVersion'>;
    contentReader: ContentReader;
    sealing?: boolean;
  },
) {
  const model = sheetModel(doc);
  const rows = model.rows.toArray();
  const columns = model.columns.toArray();
  const bindings = [...model.bindings.entries()].sort(([a], [b]) => a.localeCompare(b));
  const widths = [...model.widths.entries()].sort(([a], [b]) => a.localeCompare(b));
  const overrides = new Map<string, SheetInput>();
  const slots: { slotName: string; version: number }[] = [];
  if (options) {
    const data = new Map<string, LiveSlotRow[]>();
    const names = new Set(bindings.map(([, binding]) => binding.slot));
    const versions = [];
    const signal = new AbortController().signal;
    for (const name of names) {
      const latest = await options.repositories.readSlotVersion({ artifactId, slotName: name });
      if (!latest) continue;
      slots.push({ slotName: name, version: latest.version });
      if (options.sealing) {
        assertLiveSnapshotLimits(0, slots.length);
        versions.push(latest);
      } else {
        data.set(name, await readSlotRows(latest, options, signal));
      }
    }
    for (const version of versions) {
      data.set(version.slotName, await readSlotRows(version, options, signal));
    }
    for (const [, binding] of bindings) {
      const slot = data.get(binding.slot);
      if (!slot) continue;
      for (const [index, row] of binding.rows.entries()) {
        const record = slot[index];
        if (!record) continue;
        for (const [offset, column] of binding.columns.entries()) {
          const field = binding.fields[offset];
          if (field === undefined || !Object.hasOwn(record, field)) continue;
          const value = record[field];
          if (value === null || value === undefined || value === '') continue;
          // Values pushed to slots are data, including strings that look like formulas.
          const input: SheetInput = {
            input: typeof value === 'string' ? `'${value}` : String(value),
          };
          overrides.set(sheetCellId(row, column), input);
        }
      }
    }
  }
  return {
    rows,
    columns,
    widths,
    bindings,
    cells: sheetInputs(rows, columns, [...model.cells, ...overrides], model.inserted),
    overrides: [...overrides],
    slots,
  };
}

export function createSheetSnapshotSource(
  options?: Parameters<typeof projectSheet>[2],
): LiveSnapshotSource {
  return {
    async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
      const doc = new Y.Doc();
      try {
        replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
        const {
          slots,
          overrides: _overrides,
          ...content
        } = await projectSheet(
          doc,
          settings.artifactId,
          options && {
            ...options,
            repositories: slotReader ?? options.repositories,
            sealing: true,
          },
        );
        return {
          state: Y.encodeStateAsUpdate(doc),
          content: Buffer.from(JSON.stringify(content)),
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
    repositories: Pick<LiveRepositories, 'readState' | 'readSlotVersion' | 'getSettings'>;
    contentReader: ContentReader;
  },
  artifactId: string,
  epoch: number,
) {
  const [settings, committed] = await Promise.all([
    options.repositories.getSettings(artifactId),
    options.repositories.readState(artifactId),
  ]);
  if (settings?.liveType !== 'sheet' || committed?.state.epoch !== epoch) return undefined;
  const doc = new Y.Doc();
  try {
    replayYjsState(doc, committed);
    return (await projectSheet(doc, artifactId, options)).overrides;
  } finally {
    doc.destroy();
  }
}
