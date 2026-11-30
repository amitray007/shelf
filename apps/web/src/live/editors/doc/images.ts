import { getRenderedAttributes, mergeAttributes } from '@tiptap/core';
import {
  liveAssetName,
  liveAssetUrl,
  LiveImage,
  liveImageAssets,
  liveImageKey,
} from '@shelf/core/live/doc';
import type { Doc } from 'yjs';

import type { LiveSyncSource, SealedDataSource } from '../../editor-module.js';
import { dataSharePath } from '../data/slot-data.js';

export function liveImageExtension(
  artifactId: string,
  source: LiveSyncSource | SealedDataSource | undefined,
  room?: Doc,
) {
  const owned = room === undefined ? undefined : liveImageAssets(room);

  function imageSource(original: string, key: string) {
    const name = owned?.get(key) ?? liveAssetName(artifactId, original);
    if (name === undefined) return original;
    if (source?.kind === 'sealed') return source.entryUrl(`assets/${name}`);
    if (source === undefined || source.kind === 'member') return liveAssetUrl(artifactId, name);
    return `${dataSharePath(source)}/assets/${name}`;
  }

  const sourceText = (src: unknown) => (typeof src === 'string' ? src : '');
  const unavailable = (alt: unknown) =>
    typeof alt === 'string' && alt !== '' ? `${alt} (image unavailable)` : 'Image unavailable';

  return LiveImage.extend({
    renderHTML({ HTMLAttributes }) {
      const original = sourceText(HTMLAttributes.src);
      if (original === '') {
        const label = unavailable(HTMLAttributes.alt);
        return ['span', { role: 'img', 'aria-label': label }, label];
      }
      const src = imageSource(original, liveImageKey(original));
      return ['img', mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { src })];
    },
    addNodeView() {
      if (owned === undefined) return null;
      return ({ editor, node, view }) => {
        let original = sourceText(node.attrs.src);
        let key = liveImageKey(original);
        const placeholder = original === '';
        const dom = view.dom.ownerDocument.createElement(placeholder ? 'span' : 'img');
        let rendered = new Set<string>();

        function refreshSource() {
          if (placeholder) return;
          const src = imageSource(original, key);
          if (dom.getAttribute('src') !== src) dom.setAttribute('src', src);
        }

        const render = (current: typeof node) => {
          const { src: _src, ...attrs } = mergeAttributes(
            this.options.HTMLAttributes,
            getRenderedAttributes(current, editor.extensionManager.attributes),
          );
          if (placeholder) {
            const label = unavailable(current.attrs.alt);
            dom.textContent = label;
            Object.assign(attrs, { role: 'img', 'aria-label': label });
          }
          for (const attr of rendered) if (!(attr in attrs)) dom.removeAttribute(attr);
          for (const [attr, value] of Object.entries(attrs)) {
            const text = String(value);
            if (dom.getAttribute(attr) !== text) dom.setAttribute(attr, text);
          }
          rendered = new Set(Object.keys(attrs));
          refreshSource();
        };
        const observe: Parameters<typeof owned.observe>[0] = (event) => {
          if (event.keysChanged.has(key)) refreshSource();
        };

        render(node);
        if (!placeholder) owned.observe(observe);
        return {
          dom,
          update(current) {
            const src = sourceText(current.attrs.src);
            if (current.type !== node.type || (src === '') !== placeholder) return false;
            if (src !== original) {
              original = src;
              key = liveImageKey(src);
            }
            render(current);
            return true;
          },
          ignoreMutation: (mutation) => mutation.type !== 'selection',
          destroy() {
            if (!placeholder) owned.unobserve(observe);
          },
        };
      };
    },
  });
}
