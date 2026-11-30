import { toHexString } from 'lib0/buffer';
import { digest } from 'lib0/hash/sha256';
import type { Doc, Item } from 'yjs';

const IMAGE_ASSETS_FIELD = 'shelf:image-assets';
const encoder = new TextEncoder();

export function liveImageAssets(document: Doc) {
  return document.getMap<string>(IMAGE_ASSETS_FIELD);
}

export function liveImageKey(src: string): string {
  return toHexString(digest(encoder.encode(src)));
}

export function migrateImageKeys(document: Doc): void {
  const map = document.share.get(IMAGE_ASSETS_FIELD)?._map;
  if (map === undefined) return;
  for (const [legacyKey, head] of map) {
    if (/^[a-f0-9]{64}$/u.test(legacyKey)) continue;
    const key = liveImageKey(legacyKey);
    // A Yjs deletion keeps the map key in the encoded Item header. Rewrite the key
    // before exposing this replay, preserving the IDs that journal updates refer to.
    for (let item: Item | null = head; item !== null; item = item.left) item.parentSub = key;
    map.delete(legacyKey);
    map.set(key, head);
  }
}
