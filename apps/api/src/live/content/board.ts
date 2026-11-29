import {
  ArtifactNotFoundError,
  type ContentReader,
  type LiveRepositories,
  ShelfCoreError,
} from '@shelf/core';
import type { RoomSnapshot } from '@tldraw/sync-core';
import type { TLRecord } from '@tldraw/tlschema';

import type { BoardEngine } from '../engines/tldraw/index.js';
import {
  boardAssetPath,
  boardSchema,
  boardSnapshotSource,
  decodeBoardSnapshot,
  referencedBoardAssetIds,
} from '../engines/tldraw/snapshot.js';
import type { LiveContentAdapter } from './registry.js';

async function portableBoard(
  room: RoomSnapshot,
  artifactId: string,
  repository: Pick<LiveRepositories, 'readLiveAsset'>,
  contentReader: ContentReader,
  maxAssetBytes: number,
  signal: AbortSignal,
) {
  const records = room.documents.map(({ state }) => state as TLRecord);
  const referenced = referencedBoardAssetIds(records);
  const exported: TLRecord[] = [];
  const embedded = new Map<string, { src: string; byteCount: number }>();
  let remaining = maxAssetBytes;
  for (const record of records) {
    const path = boardAssetPath(record, artifactId);
    if (record.typeName !== 'asset' || path === undefined) {
      exported.push(record);
      continue;
    }
    if (!referenced.has(record.id)) continue;
    signal.throwIfAborted();
    let data = embedded.get(path);
    if (data === undefined) {
      const file = await repository.readLiveAsset(artifactId, path);
      if (file === undefined)
        throw new ShelfCoreError('CONTENT_UNAVAILABLE', 'A board image is unavailable.', {
          retryable: true,
        });
      const { byteCount } = file.content;
      if (byteCount <= remaining) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of await contentReader.read(file.content, { signal }))
          chunks.push(chunk);
        data = {
          src: `data:${file.mediaType};base64,${Buffer.concat(chunks).toString('base64')}`,
          byteCount,
        };
        embedded.set(path, data);
      }
    }
    if (data === undefined || data.byteCount > remaining)
      throw new ShelfCoreError(
        'LIVE_STATE_TOO_LARGE',
        'The export exceeds the board asset limit.',
        {
          retryable: false,
        },
      );
    remaining -= data.byteCount;
    exported.push({ ...record, props: { ...record.props, src: data.src } } as TLRecord);
  }
  return {
    tldrawFileFormatVersion: 1,
    schema: room.schema ?? boardSchema.serialize(),
    records: exported,
  };
}

export function createBoardContentAdapter(
  repository: Pick<LiveRepositories, 'readState' | 'readLiveAsset'>,
  apply: BoardEngine['applyBoardOperations'],
  { contentReader, maxAssetBytes }: { contentReader: ContentReader; maxAssetBytes: number },
): LiveContentAdapter {
  return {
    async read(settings, format, signal) {
      if (format !== 'json' && format !== 'tldr')
        throw new ShelfCoreError('INVALID_REQUEST', 'Boards support json and tldr.', {
          retryable: false,
        });
      const { artifactId } = settings;
      const committed = await repository.readState(artifactId);
      if (committed === undefined) throw new ArtifactNotFoundError();
      if (format === 'tldr') {
        const room = decodeBoardSnapshot(committed.state.state);
        return {
          apiVersion: 'v1',
          artifactId,
          format,
          content: await portableBoard(
            room,
            artifactId,
            repository,
            contentReader,
            maxAssetBytes,
            signal,
          ),
        };
      }
      const snapshot = await boardSnapshotSource.snapshot({
        settings,
        ...committed,
        sequence: committed.state.committedSequence,
      });
      return {
        apiVersion: 'v1',
        artifactId,
        format,
        content: JSON.parse(Buffer.from(snapshot.content).toString('utf8')) as unknown,
      };
    },
    async edit(context, request) {
      if (request.liveType !== 'board' || request.idempotencyKey === undefined)
        throw new ShelfCoreError('INVALID_REQUEST', 'Board edits require an idempotency key.', {
          retryable: false,
        });
      const { artifactId, epoch } = context.settings;
      const name = await context.actorName();
      context.signal.throwIfAborted();
      const committed = await apply({
        artifactId,
        expectedEpoch: epoch,
        actorId: context.actorId,
        authority: context.authority,
        operations: request.operations,
        idempotencyKey: request.idempotencyKey,
        name,
        signal: context.signal,
        ...(request.status === undefined ? {} : { status: request.status }),
      });
      return { apiVersion: 'v1', artifactId, ...committed };
    },
  };
}
