import type { ContentReader, LiveRepositories, LiveSnapshotSource } from '@shelf/core';
import { dataTileSlot, readDataDashboard } from '@shelf/core/live/data';
import { sheetModel } from '@shelf/core/live/sheets';
import { slideChartSlots } from '@shelf/core/live/slides';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';
import { readDoc } from './content/doc.js';
import { projectRichText } from './content/rich-text.js';
import { liveTreeBudget } from './content/tree.js';

import { createSheetSnapshotSource } from './sheets/content.js';
import { boardSnapshotSource } from './engines/tldraw/snapshot.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function slotNames(projection: ReturnType<typeof readDataDashboard> | { content?: unknown[] }) {
  return new Set(
    'tiles' in projection
      ? Object.values(projection.tiles).flatMap((tile) => dataTileSlot(tile) ?? [])
      : slideChartSlots(projection.content ?? []),
  );
}

export async function committedSlotNames(
  repository: Pick<LiveRepositories, 'readState'>,
  settings: { artifactId: string; epoch: number; liveType: 'data' | 'slides' | 'doc' | 'sheet' },
): Promise<ReadonlySet<string> | undefined> {
  const stored = await repository.readState(settings.artifactId);
  if (stored?.state.epoch !== settings.epoch) return undefined;
  const doc = new Y.Doc();
  try {
    replayYjsState(doc, stored);
    if (settings.liveType === 'data') return slotNames(readDataDashboard(doc));
    if (settings.liveType === 'slides') return slotNames(projectRichText(doc, 'slides'));
    if (settings.liveType === 'sheet')
      return new Set([...sheetModel(doc).bindings.values()].map(({ slot }) => slot));
    return slotNames(readDoc(doc).toJSON() as { content?: unknown[] });
  } finally {
    doc.destroy();
  }
}

export const yjsSnapshotSource: LiveSnapshotSource = {
  async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
    const doc = new Y.Doc();
    try {
      replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
      const type = settings.liveType;
      const projection =
        type === 'slides'
          ? projectRichText(doc, 'slides')
          : type === 'data'
            ? readDataDashboard(doc)
            : undefined;
      const content = projection ?? readDoc(doc).toJSON();
      if (type === 'data') liveTreeBudget().json(content, 0);
      const slots: { slotName: string; version: number }[] = [];
      if ((type === 'data' || type === 'slides' || type === 'doc') && slotReader !== undefined) {
        for (const slotName of slotNames(projection ?? (content as { content?: unknown[] }))) {
          const version = await slotReader.readSlotVersion({
            artifactId: settings.artifactId,
            slotName,
          });
          if (version !== undefined) slots.push({ slotName, version: version.version });
        }
      }
      return {
        state: Y.encodeStateAsUpdate(doc),
        content: Buffer.from(JSON.stringify(canonical(content))),
        slots,
        assets: [],
      };
    } finally {
      doc.destroy();
    }
  },
};

export function createLiveSnapshotSource(options: {
  repositories: Pick<LiveRepositories, 'readSlotVersion'>;
  contentReader: ContentReader;
}): LiveSnapshotSource {
  const sheets = createSheetSnapshotSource(options);
  return {
    snapshot(input) {
      const type = input.settings.liveType;
      const source =
        type === 'sheet' ? sheets : type === 'board' ? boardSnapshotSource : yjsSnapshotSource;
      return source.snapshot(input);
    },
  };
}
