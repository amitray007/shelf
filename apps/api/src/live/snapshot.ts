import type { LiveRepositories, LiveSnapshotInput, LiveSnapshotSource } from '@shelf/core';
import { dataTileSlot, readDataDashboard } from '@shelf/core/live/data';
import { liveImageAssets } from '@shelf/core/live/doc';
import { sheetModel } from '@shelf/core/live/sheets';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';
import { readDoc } from './content/doc.js';
import {
  obsoleteImageBindings,
  projectOwnedImages,
  richTextImageSources,
} from './content/images.js';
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

function yjsProjection(doc: Y.Doc, type: LiveSnapshotInput['settings']['liveType']) {
  if (type === 'slides') return projectRichText(doc, 'slides');
  if (type === 'data') {
    const projection = readDataDashboard(doc);
    liveTreeBudget().json(projection, 0);
    return projection;
  }
  return readDoc(doc).toJSON() as { content?: unknown[] };
}

function projectionSlotNames(projection: ReturnType<typeof yjsProjection>) {
  return new Set(
    'tiles' in projection
      ? Object.values(projection.tiles).flatMap((tile) => dataTileSlot(tile) ?? [])
      : slideChartSlots(projection.content ?? []),
  );
}

function yjsSlotNames(doc: Y.Doc, type: LiveSnapshotInput['settings']['liveType']): Set<string> {
  if (type === 'board') return new Set();
  if (type === 'sheet')
    return new Set([...sheetModel(doc).bindings.values()].map(({ slot }) => slot));
  return projectionSlotNames(yjsProjection(doc, type));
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
    return yjsSlotNames(doc, settings.liveType);
  } finally {
    doc.destroy();
  }
}

function snapshotSlotNames({ settings, state, tail, sequence }: LiveSnapshotInput) {
  const doc = new Y.Doc();
  try {
    replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
    return yjsSlotNames(doc, settings.liveType);
  } finally {
    doc.destroy();
  }
}

function pruneSnapshotBindings(doc: Y.Doc, content: JSONContent) {
  const obsolete = obsoleteImageBindings(doc, new Set(richTextImageSources(content).values()));
  if (obsolete.length === 0) return undefined;
  const replayState = Y.encodeStateAsUpdate(doc);
  const bindings = liveImageAssets(doc);
  doc.transact(() => {
    for (const key of obsolete) bindings.delete(key);
  });
  return replayState;
}

export const yjsSnapshotSource: LiveSnapshotSource = {
  slotNames: snapshotSlotNames,
  async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
    const doc = new Y.Doc();
    try {
      replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
      const content = yjsProjection(doc, settings.liveType);
      const replayState =
        settings.liveType === 'doc' || settings.liveType === 'slides'
          ? pruneSnapshotBindings(doc, content as JSONContent)
          : undefined;
      const assets =
        settings.liveType === 'doc' || settings.liveType === 'slides'
          ? projectOwnedImages(doc, content as JSONContent, settings.artifactId)
          : [];
      const slots: { slotName: string; version: number }[] = [];
      if (slotReader !== undefined) {
        for (const slotName of projectionSlotNames(content)) {
          const version = await slotReader.readSlotVersion({
            artifactId: settings.artifactId,
            slotName,
          });
          if (version !== undefined) slots.push({ slotName, version: version.version });
        }
      }
      return {
        state: Y.encodeStateAsUpdate(doc),
        ...(replayState === undefined ? {} : { replayState }),
        content: Buffer.from(JSON.stringify(canonical(content))),
        slots,
        assets,
      };
    } finally {
      doc.destroy();
    }
  },
};

export function createLiveSnapshotSource(): LiveSnapshotSource {
  const sheets = createSheetSnapshotSource();
  return {
    slotNames: snapshotSlotNames,
    snapshot(input) {
      const type = input.settings.liveType;
      const source =
        type === 'sheet' ? sheets : type === 'board' ? boardSnapshotSource : yjsSnapshotSource;
      return source.snapshot(input);
    },
  };
}
