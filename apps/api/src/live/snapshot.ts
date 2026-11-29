import type { LiveRepositories, LiveSnapshotInput, LiveSnapshotSource } from '@shelf/core';
import { dataTileSlot, readDataDashboard } from '@shelf/core/live/data';
import { sheetModel } from '@shelf/core/live/sheets';
import { slideChartSlots } from '@shelf/core/live/slides';
import { replayYjsState } from '@shelf/core/live/yjs';
import * as Y from 'yjs';
import { readDoc } from './content/doc.js';

import { createSheetSnapshotSource } from './sheets/content.js';
import { boardSnapshotSource } from './engines/tldraw/snapshot.js';

function prosemirror(node: Y.XmlElement | Y.XmlText): unknown[] {
  if (node instanceof Y.XmlText) {
    return node
      .toDelta()
      .map(({ insert, attributes }: { insert: string; attributes?: Record<string, unknown> }) => ({
        type: 'text',
        text: insert,
        ...(attributes === undefined
          ? {}
          : {
              marks: Object.entries(attributes).map(([type, attrs]) => ({ type, attrs })),
            }),
      }));
  }
  const attrs = node.getAttributes();
  const content = node
    .toArray()
    .flatMap((child) =>
      child instanceof Y.XmlElement || child instanceof Y.XmlText ? prosemirror(child) : [],
    );
  return [
    {
      type: node.nodeName,
      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
      ...(content.length > 0 ? { content } : {}),
    },
  ];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function slidesProjection(doc: Y.Doc) {
  return {
    type: 'doc',
    content: doc
      .getXmlFragment('default')
      .toArray()
      .flatMap((node) =>
        node instanceof Y.XmlElement || node instanceof Y.XmlText ? prosemirror(node) : [],
      ),
  };
}

function yjsProjection(doc: Y.Doc, type: LiveSnapshotInput['settings']['liveType']) {
  if (type === 'data') return readDataDashboard(doc);
  if (type === 'slides') return slidesProjection(doc);
  if (type === 'doc') return readDoc(doc).toJSON();
  return doc.toJSON();
}

function yjsSlotNames(doc: Y.Doc, type: LiveSnapshotInput['settings']['liveType']): Set<string> {
  if (type === 'sheet')
    return new Set([...sheetModel(doc).bindings.values()].map(({ slot }) => slot));
  if (type === 'data')
    return new Set(
      Object.values(readDataDashboard(doc).tiles).flatMap((tile) => dataTileSlot(tile) ?? []),
    );
  if (type === 'slides' || type === 'doc')
    return new Set(slideChartSlots(yjsProjection(doc, type).content ?? []));
  return new Set();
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

export const yjsSnapshotSource: LiveSnapshotSource = {
  slotNames: snapshotSlotNames,
  async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
    const doc = new Y.Doc();
    try {
      replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
      const content = yjsProjection(doc, settings.liveType);
      const slots: { slotName: string; version: number }[] = [];
      if (slotReader !== undefined) {
        for (const slotName of yjsSlotNames(doc, settings.liveType)) {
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
