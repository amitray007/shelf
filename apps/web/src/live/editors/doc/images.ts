import { mergeAttributes } from '@tiptap/core';
import { liveAssetName, liveAssetUrl, LiveImage, liveImageAssets } from '@shelf/core/live/doc';
import type { Doc } from 'yjs';

import type { LiveSyncSource, SealedDataSource } from '../../editor-module.js';
import { dataSharePath } from '../data/slot-data.js';

export function liveImageExtension(
  artifactId: string,
  source: LiveSyncSource | SealedDataSource | undefined,
  document?: Doc,
) {
  const owned = document === undefined ? undefined : liveImageAssets(document);
  return LiveImage.extend({
    renderHTML({ HTMLAttributes }) {
      const original = typeof HTMLAttributes.src === 'string' ? HTMLAttributes.src : '';
      const name = owned?.get(original) ?? liveAssetName(artifactId, original);
      const src =
        name === undefined
          ? original
          : source?.kind === 'sealed'
            ? source.entryUrl(`assets/${name}`)
            : source === undefined || source.kind === 'member'
              ? liveAssetUrl(artifactId, name)
              : `${dataSharePath(source)}/assets/${name}`;
      return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { src })];
    },
  });
}
