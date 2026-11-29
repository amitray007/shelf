import { LIVE_SNAPSHOT_FILES, type LiveSlotRow } from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  assertLiveSnapshotLimits,
  ShareNotFoundError,
  type ContentReader,
  type LiveRepositories,
  type LiveSettings,
  type LiveSlotReadRepositories,
  type LiveSnapshotSource,
} from '@shelf/core';
import { replayYjsState } from '@shelf/core/live/yjs';
import {
  initializeSheet,
  projectSheetBindings,
  sheetInputs,
  sheetModel,
  type EngineCell,
} from '@shelf/core/live/sheets';
import * as Y from 'yjs';
import { readLiveJson, readSlotRows } from '../slots.js';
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

export async function projectSheet(
  doc: Y.Doc,
  artifactId: string,
  options: SheetSlots,
  signal?: AbortSignal,
) {
  const model = sheetModel(doc);
  const projection = sheetProjection(model);
  const { slots, overrides } = await readBindings(projection.bindings, artifactId, options, signal);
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

async function withCommittedSheet<T>(
  snapshot: LiveSlotReadRepositories,
  { artifactId, epoch }: Pick<LiveSettings, 'artifactId' | 'epoch'>,
  read: (doc: Y.Doc) => Promise<T>,
): Promise<T | undefined> {
  const committed = await snapshot.readState(artifactId);
  if (committed?.state.epoch !== epoch) return undefined;
  const doc = new Y.Doc();
  try {
    replayYjsState(doc, committed);
    return await read(doc);
  } finally {
    doc.destroy();
  }
}

export async function readWorkingSheet(
  options: {
    repositories: Pick<LiveRepositories, 'withSlotRead'>;
    contentReader: ContentReader;
  },
  settings: LiveSettings,
  signal: AbortSignal,
) {
  return options.repositories.withSlotRead(
    async (snapshot) => {
      signal.throwIfAborted();
      const sheet = await withCommittedSheet(snapshot, settings, (doc) =>
        projectSheet(doc, settings.artifactId, { ...options, repositories: snapshot }, signal),
      );
      if (sheet === undefined) throw new ArtifactNotFoundError();
      return sheet;
    },
    async (sheet) => sheet,
  );
}

type SealedSheet = ReturnType<typeof sheetProjection> & {
  cells: EngineCell[];
  bindingValues?: 'slots';
};

export async function readSealedSheet(
  repositories: Pick<LiveRepositories, 'readLiveSnapshot'>,
  reader: ContentReader,
  {
    artifactId,
    revisionId,
    signal,
  }: { artifactId: string; revisionId: string; signal: AbortSignal },
) {
  const snapshot = await repositories.readLiveSnapshot(artifactId, revisionId);
  const files = new Map(snapshot?.entries.map((entry) => [entry.path, entry]));
  const content = files.get(LIVE_SNAPSHOT_FILES.content);
  if (content?.kind !== 'file') throw new ShareNotFoundError();
  const { rows, columns, widths, bindings, cells, bindingValues } = await readLiveJson<SealedSheet>(
    reader,
    content.content,
    signal,
  );
  if (bindingValues !== 'slots' || bindings.length === 0)
    return { rows, columns, widths, bindings, cells };
  const index = files.get(LIVE_SNAPSHOT_FILES.slots);
  if (index?.kind !== 'file') throw new ShareNotFoundError();
  const slots = await readLiveJson<{ slotName: string; path: string }[]>(
    reader,
    index.content,
    signal,
  );
  const paths = new Map(slots.map(({ slotName, path }) => [slotName, path]));
  const projected = await projectSheetBindings(bindings, async (slot) => {
    signal.throwIfAborted();
    const path = paths.get(slot);
    if (path === undefined) return [];
    const file = files.get(path);
    if (!path.startsWith('slots/') || file?.kind !== 'file') throw new ShareNotFoundError();
    return readLiveJson<LiveSlotRow[]>(reader, file.content, signal);
  }).catch(sheetError);
  return {
    rows,
    columns,
    widths,
    bindings,
    cells: [...cells, ...sheetInputs(rows, columns, projected)],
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
      return withCommittedSheet(snapshot, settings, async (doc) => {
        const { overrides } = await readBindings(
          sheetBindings(sheetModel(doc)),
          artifactId,
          { ...options, repositories: snapshot },
          signal,
        );
        return overrides;
      });
    },
    async (cells) => cells,
  );
}
