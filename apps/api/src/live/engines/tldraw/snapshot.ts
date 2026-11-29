import { LIVE_LIMITS } from '@shelf/contracts';
import { type LiveSnapshotSource, ShelfCoreError } from '@shelf/core';
import { InMemorySyncStorage, type RoomSnapshot, TLSocketRoom } from '@tldraw/sync-core';
import { createTLSchema, type TLRecord } from '@tldraw/tlschema';

export const boardSchema = createTLSchema();

export function encodeBoardSnapshot(snapshot: RoomSnapshot): Uint8Array {
  const bytes = Buffer.from(JSON.stringify(snapshot));
  if (bytes.length > LIVE_LIMITS.stateBytes) {
    throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', 'The board exceeds its state limit.', {
      retryable: false,
    });
  }
  return bytes;
}

export function decodeBoardSnapshot(bytes: Uint8Array): RoomSnapshot {
  return JSON.parse(Buffer.from(bytes).toString('utf8')) as RoomSnapshot;
}

export function emptyBoardSnapshot(): Uint8Array {
  const storage = new InMemorySyncStorage<TLRecord>();
  const room = new TLSocketRoom({ storage, schema: boardSchema });
  try {
    return encodeBoardSnapshot(storage.getSnapshot());
  } finally {
    room.close();
  }
}

export function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => compare(a, b))
      .map(([key, entry]) => [key, canonicalJson(entry)]),
  );
}

function compare(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export function boardAssetUrl(artifactId: string, name: string): string {
  return `/api/v1/live/${artifactId}/assets/${name}`;
}

function assetPath(record: TLRecord, artifactId: string): string[] {
  if (record.typeName !== 'asset' || !['image', 'video'].includes(record.type)) return [];
  const src = record.props.src;
  const prefix = boardAssetUrl(artifactId, '');
  if (typeof src !== 'string' || !src.startsWith(prefix)) return [];
  const name = src.slice(prefix.length);
  return /^[a-f0-9]{64}$/u.test(name) ? [`assets/${name}`] : [];
}

export function boardSnapshotAssets(snapshot: RoomSnapshot, artifactId: string): string[] {
  return [
    ...new Set(snapshot.documents.flatMap(({ state }) => assetPath(state as TLRecord, artifactId))),
  ].sort();
}

export const boardSnapshotSource: LiveSnapshotSource = {
  async snapshot({ settings, state, sequence }) {
    if (settings.liveType !== 'board' || state.committedSequence !== sequence) {
      throw new ShelfCoreError('LIVE_EDIT_CONFLICT', 'The committed board sequence changed.', {
        retryable: false,
      });
    }
    const snapshot = decodeBoardSnapshot(state.state);
    const records = snapshot.documents
      .map(({ state: record }) => record as TLRecord)
      .sort((a, b) => compare(a.id, b.id));
    return {
      state: state.state,
      content: Buffer.from(JSON.stringify(canonicalJson(records))),
      assets: boardSnapshotAssets(snapshot, settings.artifactId),
      slots: [],
    };
  },
};
