import { getSchema } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { UniqueID } from '@tiptap/extension-unique-id';
import { StarterKit } from '@tiptap/starter-kit';

import { SlotChartNode } from './chart-node.js';

export const liveDocField = 'default';

export function liveDocExtensions(
  ids: Partial<typeof UniqueID.options> = {},
  chart = SlotChartNode,
) {
  return [
    StarterKit.configure({ undoRedo: false }),
    TableKit,
    Image,
    chart,
    UniqueID.configure({ ...ids, types: 'all' }),
  ];
}

export function liveDocSchema() {
  return getSchema(liveDocExtensions());
}

export { MarkdownManager } from '@tiptap/markdown';
export { generateUniqueIds } from '@tiptap/extension-unique-id';
