import type { ContentReader, LiveRepositories, LiveSnapshotSource } from '@shelf/core';
import { dataMaps, readDataDashboard } from '@shelf/core/live/data';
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

export const yjsSnapshotSource: LiveSnapshotSource = {
  async snapshot({ settings, state, tail, sequence, slots: slotReader }) {
    const doc = new Y.Doc();
    try {
      replayYjsState(doc, { state, tail: tail.filter((entry) => entry.sequence <= sequence) });
      const type = settings.liveType;
      const content =
        type === 'doc'
          ? readDoc(doc).toJSON()
          : type === 'slides'
            ? {
                type: 'doc',
                content: doc
                  .getXmlFragment('default')
                  .toArray()
                  .flatMap((node) =>
                    node instanceof Y.XmlElement || node instanceof Y.XmlText
                      ? prosemirror(node)
                      : [],
                  ),
              }
            : type === 'data'
              ? readDataDashboard(doc)
              : doc.toJSON();
      const slots: { slotName: string; version: number }[] = [];
      if ((type === 'data' || type === 'slides' || type === 'doc') && slotReader !== undefined) {
        const names = new Set(
          type === 'data'
            ? [...dataMaps(doc).tiles.values()].map((tile) => tile.slot)
            : slideChartSlots((content as { content?: unknown[] }).content ?? []),
        );
        for (const slotName of names) {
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
