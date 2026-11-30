import { createHash } from 'node:crypto';
import type { ContentStore } from '@shelf/core';

export function imageAssetName(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function storeLiveAssetBytes(
  store: ContentStore,
  bytes: Uint8Array,
  name: string,
  signal?: AbortSignal,
) {
  const staged = await store.stage(
    (async function* () {
      yield bytes;
    })(),
    signal === undefined ? {} : { signal },
  );
  try {
    return await store.seal(staged, { byteCount: bytes.byteLength, contentHash: `sha256:${name}` });
  } catch (error) {
    await store.discard(staged).catch(() => undefined);
    throw error;
  }
}
