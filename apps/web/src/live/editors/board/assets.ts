import type { TLAssetStore } from 'tldraw';

import { boardSharePath } from '../../connection/board.js';
import type { LiveSyncSource } from '../../editor-module.js';

export function boardAssetName(artifactId: string, src: unknown) {
  const member = `/api/v1/live/${encodeURIComponent(artifactId)}/assets`;
  if (typeof src !== 'string' || !src.startsWith(`${member}/`)) return undefined;
  const name = src.slice(member.length + 1);
  return /^[a-f0-9]{64}$/u.test(name) ? name : undefined;
}

export function boardAssets(
  artifactId: string,
  source: LiveSyncSource,
  ready: () => boolean | Promise<boolean>,
): TLAssetStore {
  const member = `/api/v1/live/${encodeURIComponent(artifactId)}/assets`;
  const share = boardSharePath(source);

  return {
    async upload(_asset, file, signal) {
      if (source.kind !== 'member') throw new Error('This whiteboard is read-only.');
      const body = new FormData();
      body.append('file', file);
      const response = await fetch(member, {
        method: 'POST',
        credentials: 'same-origin',
        body,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) throw new Error('Whiteboard image upload failed.');
      const value: unknown = await response.json();
      if (typeof value === 'object' && value !== null && 'src' in value) {
        const name = boardAssetName(artifactId, value.src);
        if (name !== undefined) return { src: `${member}/${name}` };
      }
      throw new Error('Invalid whiteboard image URL.');
    },
    async resolve(asset) {
      const name = boardAssetName(artifactId, asset.props.src);
      if (name === undefined) return null;
      if (share === undefined) return `${member}/${name}`;
      return (await ready()) ? `${share}/assets/${name}` : null;
    },
  };
}
