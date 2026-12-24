import { getSchema, type JSONContent } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import { UniqueID } from '@tiptap/extension-unique-id';
import { StarterKit } from '@tiptap/starter-kit';
import { SlotChartNode } from './chart-node.js';
import { createLiveMarkdown, fitDocSchema } from './markdown.js';

export const liveDocField = 'default';

export { liveImageAssets, liveImageKey } from '../yjs/image-bindings.js';

export function liveAssetUrl(artifactId: string, name: string): string {
  return `/api/v1/live/${artifactId}/assets/${name}`;
}

export function liveAssetName(artifactId: string, src: string) {
  const prefix = liveAssetUrl(artifactId, '');
  if (src.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(src.slice(prefix.length)))
    return src.slice(prefix.length);
}

export function* liveImageNodes(node: JSONContent): Generator<JSONContent> {
  if (node.type === 'image') yield node;
  for (const child of node.content ?? []) yield* liveImageNodes(child);
}

export function liveDocExtensions(
  ids: Partial<typeof UniqueID.options> = {},
  chart = SlotChartNode,
  image = Image,
) {
  return [
    StarterKit.configure({ undoRedo: false }),
    TableKit,
    image,
    chart,
    UniqueID.configure({ ...ids, types: 'all' }),
  ];
}

export function liveDocSchema() {
  return getSchema(liveDocExtensions());
}

let markdown: ReturnType<typeof createLiveMarkdown> | undefined;

export function liveMarkdown() {
  return (markdown ??= createLiveMarkdown(liveDocExtensions()));
}

export function parseLiveMarkdown(content: string): JSONContent[] {
  return (liveMarkdown().parse(content).content ?? []).flatMap(fitDocSchema);
}

export { trimEndOf } from './markdown.js';
export { generateUniqueIds } from '@tiptap/extension-unique-id';
export { Image as LiveImage } from '@tiptap/extension-image';
