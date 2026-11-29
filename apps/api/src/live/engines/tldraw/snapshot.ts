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

export function boardAssetPath(record: TLRecord, artifactId: string): string | undefined {
  if (record.typeName !== 'asset' || !['image', 'video'].includes(record.type)) return;
  const src = record.props.src;
  const prefix = boardAssetUrl(artifactId, '');
  if (typeof src !== 'string' || !src.startsWith(prefix)) return;
  const name = src.slice(prefix.length);
  if (/^[a-f0-9]{64}$/u.test(name)) return `assets/${name}`;
}

export function boardSnapshotAssets(snapshot: RoomSnapshot, artifactId: string): string[] {
  return assetPaths(
    snapshot.documents.map(({ state }) => state as TLRecord),
    artifactId,
  );
}

function assetPaths(records: readonly TLRecord[], artifactId: string): string[] {
  return [
    ...new Set(
      records
        .map((record) => boardAssetPath(record, artifactId))
        .filter((path): path is string => path !== undefined),
    ),
  ].sort();
}

export function referencedBoardAssetIds(records: readonly TLRecord[]): ReadonlySet<string> {
  const referenced = new Set<string>();
  for (const record of records) {
    if (
      record.typeName === 'shape' &&
      (record.type === 'image' || record.type === 'video') &&
      record.props.assetId !== null
    )
      referenced.add(record.props.assetId);
  }
  return referenced;
}

function referencedAssetPaths(records: readonly TLRecord[], artifactId: string): string[] {
  const ids = referencedBoardAssetIds(records);
  return assetPaths(
    records.filter((record) => ids.has(record.id)),
    artifactId,
  );
}

export function boardReferencesAsset(
  snapshot: RoomSnapshot,
  artifactId: string,
  path: string,
): boolean {
  return referencedAssetPaths(
    snapshot.documents.map(({ state }) => state as TLRecord),
    artifactId,
  ).includes(path);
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
      assets: referencedAssetPaths(records, settings.artifactId),
      slots: [],
    };
  },
};
