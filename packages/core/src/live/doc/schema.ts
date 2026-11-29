import { getSchema } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { UniqueID } from '@tiptap/extension-unique-id';
import { StarterKit } from '@tiptap/starter-kit';

export const liveDocField = 'default';

export function liveDocExtensions(ids: Partial<typeof UniqueID.options> = {}) {
  return [
    StarterKit.configure({ undoRedo: false }),
    TableKit,
    Image,
    UniqueID.configure({ ...ids, types: 'all' }),
  ];
}

export function liveDocSchema() {
  return getSchema(liveDocExtensions());
}

export { MarkdownManager } from '@tiptap/markdown';
export { generateUniqueIds } from '@tiptap/extension-unique-id';
