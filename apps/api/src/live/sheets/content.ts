import {
  LIVE_PROJECTION_BYTES,
  LIVE_SNAPSHOT_FILES,
  type LiveSealedSlotEntry,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  assertLiveSnapshotLimits,
  ShareNotFoundError,
  ShelfCoreError,
  type ContentReader,
  type LiveRepositories,
  type LiveSettings,
  type LiveSlotReadRepositories,
  type LiveSlotVersion,
  type LiveSnapshotSource,
  type SealedContent,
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
import { captureSlotRows, parseSlotRows, readLiveBytes } from '../slots.js';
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

function assertSheetInputBudget(bytes: number) {
  if (bytes > LIVE_PROJECTION_BYTES) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The sheet input exceeds 32 MiB.', {
      retryable: false,
    });
  }
}

function boundSlotNames(bindings: ReturnType<typeof sheetBindings>) {
  return new Set(bindings.map(([, binding]) => binding.slot));
}

async function selectBoundSlots(
  snapshot: Pick<LiveSlotReadRepositories, 'readSlotVersion'>,
  bindings: ReturnType<typeof sheetBindings>,
  artifactId: string,
  signal: AbortSignal,
) {
  const versions = new Map<string, LiveSlotVersion>();
  for (const slotName of boundSlotNames(bindings)) {
    signal.throwIfAborted();
    const version = await snapshot.readSlotVersion({ artifactId, slotName });
    if (version === undefined) continue;
    versions.set(slotName, version);
  }
  return versions;
}

function projectBoundSlots(
  bindings: ReturnType<typeof sheetBindings>,
  versions: ReadonlyMap<string, LiveSlotVersion>,
  reader: ContentReader,
  signal: AbortSignal,
) {
  return projectSheetBindings(bindings, async (name) => {
    signal.throwIfAborted();
    const version = versions.get(name);
    return version === undefined
      ? []
      : parseSlotRows(await captureSlotRows(version, reader, signal));
  }).catch(sheetError);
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
  const sheet = await options.repositories.withSlotRead(
    async (snapshot) => {
      signal.throwIfAborted();
      const selection = await withCommittedSheet(snapshot, settings, async (doc) => {
        const model = sheetModel(doc);
        const projection = sheetProjection(model);
        const versions = await selectBoundSlots(
          snapshot,
          projection.bindings,
          settings.artifactId,
          signal,
        );
        return {
          projection,
          versions,
          cells: [...model.cells],
          inserted: new Map(model.inserted),
        };
      });
      if (selection === undefined) throw new ArtifactNotFoundError();
      return selection;
    },
    async (selection) => ({
      ...selection,
      overrides: await projectBoundSlots(
        selection.projection.bindings,
        selection.versions,
        options.contentReader,
        signal,
      ),
    }),
  );
  const { overrides, versions, projection, cells, inserted } = sheet;
  return {
    ...projection,
    cells: sheetInputs(projection.rows, projection.columns, [...cells, ...overrides], inserted),
    slots: [...versions].map(([slotName, version]) => ({ slotName, version: version.version })),
  };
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
  assertSheetInputBudget(content.content.byteCount);
  const { rows, columns, widths, bindings, cells, bindingValues } = JSON.parse(
    (await readLiveBytes(reader, content.content, signal)).toString('utf8'),
  ) as SealedSheet;
  if (bindingValues !== 'slots' || bindings.length === 0)
    return { rows, columns, widths, bindings, cells };
  const index = files.get(LIVE_SNAPSHOT_FILES.slots);
  if (index?.kind !== 'file') throw new ShareNotFoundError();
  assertSheetInputBudget(index.content.byteCount);
  const slots = JSON.parse(
    (await readLiveBytes(reader, index.content, signal)).toString('utf8'),
  ) as LiveSealedSlotEntry[];
  const paths = new Map(slots.map(({ slotName, path }) => [slotName, path]));
  const sources = new Map<string, SealedContent>();
  for (const slot of boundSlotNames(bindings)) {
    signal.throwIfAborted();
    const path = paths.get(slot);
    if (path === undefined) continue;
    const file = files.get(path);
    if (!path.startsWith('slots/') || file?.kind !== 'file') throw new ShareNotFoundError();
    sources.set(slot, file.content);
  }
  const projected = await projectSheetBindings(bindings, async (slot) => {
    signal.throwIfAborted();
    const source = sources.get(slot);
    return source === undefined ? [] : parseSlotRows(await readLiveBytes(reader, source, signal));
  }).catch(sheetError);
  return {
    rows,
    columns,
    widths,
    bindings,
    cells: [...cells, ...sheetInputs(rows, columns, projected)],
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
          for (const slotName of boundSlotNames(bindings)) {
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
  const sheet = await options.repositories.withSlotRead(
    async (snapshot) => {
      const settings = await snapshot.getSettings(artifactId);
      if (settings?.liveType !== 'sheet' || settings.epoch !== epoch) return undefined;
      return withCommittedSheet(snapshot, settings, async (doc) => {
        const bindings = sheetBindings(sheetModel(doc));
        const versions = await selectBoundSlots(snapshot, bindings, artifactId, signal);
        const heads = await snapshot.listSlotHeads(artifactId, [...boundSlotNames(bindings)]);
        return { bindings, versions, heads };
      });
    },
    async (selection) => {
      if (selection === undefined) return undefined;
      const cells = await projectBoundSlots(
        selection.bindings,
        selection.versions,
        options.contentReader,
        signal,
      );
      return { cells: [...cells], heads: selection.heads };
    },
  );
  return sheet;
}
