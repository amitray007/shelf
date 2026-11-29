import { LiveIdempotencyKeySchema, type LiveTicketProof } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import type { FastifyInstance } from 'fastify';
import { Value } from 'typebox/value';

import type { ShelfAppDependencies } from '../../../app.js';
import type { LiveEngineHandler, LiveFirstMessage } from '../../engines.js';
import type { LiveRoutesOptions } from '../../routes.js';
import { registerBoardAssets } from './assets.js';
import { boardConflict, validateOperations } from './operations.js';
import { boardPeer } from './presence.js';
import {
  type ApplyBoardOperationsInput,
  type BoardEditResult,
  BoardRoom,
  type BoardRoomDependencies,
} from './room.js';

export { type ApplyBoardOperationsInput, type BoardEditResult } from './room.js';
export { boardSnapshotSource, emptyBoardSnapshot } from './snapshot.js';

export interface BoardEngine {
  register(app: FastifyInstance, dependencies: ShelfAppDependencies, live: LiveRoutesOptions): void;
  applyBoardOperations(input: ApplyBoardOperationsInput): Promise<BoardEditResult>;
  invalidateEpoch(artifactId: string, epoch: number): void;
  close(): Promise<void>;
}

function decode(first: LiveFirstMessage): LiveTicketProof | undefined {
  if (first.binary) return undefined;
  try {
    const message = JSON.parse(first.data.toString()) as { type?: unknown } & LiveTicketProof;
    if (message.type !== 'connect' || message.engine !== 'tldraw') return undefined;
    const { artifactId, engine, ticket } = message;
    return { artifactId, engine, ticket };
  } catch {
    return undefined;
  }
}

export function createBoardEngine(
  dependencies: BoardRoomDependencies,
  licenseKey = process.env.SHELF_TLDRAW_LICENSE_KEY,
): BoardEngine | undefined {
  if (!licenseKey?.trim()) return undefined;

  const rooms = new Map<string, Promise<BoardRoom>>();
  let closing = false;

  async function load(artifactId: string, epoch: number): Promise<BoardRoom> {
    const current = await dependencies.repositories.transaction(artifactId, (repositories) =>
      repositories.readState(artifactId),
    );
    if (closing || current?.state.epoch !== epoch) throw boardConflict('The board epoch changed.');
    return new BoardRoom(current.state, dependencies, () => rooms.delete(artifactId));
  }

  async function get(artifactId: string, expectedEpoch?: number): Promise<BoardRoom> {
    if (closing) throw boardConflict('The board engine is closing.');
    const settings = await dependencies.repositories.getSettings(artifactId);
    if (settings?.liveType !== 'board') {
      throw new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The board was not found.', {
        retryable: false,
      });
    }
    if (expectedEpoch !== undefined && settings.epoch !== expectedEpoch) {
      throw boardConflict('The board epoch changed.');
    }
    const existing = rooms.get(artifactId);
    if (existing !== undefined) {
      const room = await existing;
      if (room.epoch === settings.epoch && !room.closed) return room;
      room.close();
      return get(artifactId, expectedEpoch);
    }
    const pending = load(artifactId, settings.epoch).catch((error: unknown) => {
      rooms.delete(artifactId);
      throw error;
    });
    rooms.set(artifactId, pending);
    return pending;
  }

  const handler: LiveEngineHandler = async (socket, claims, signal, first) => {
    const room = await get(claims.artifactId, claims.epoch);
    room.attach(socket, boardPeer(claims), signal, first);
  };

  async function close(): Promise<void> {
    closing = true;
    const results = await Promise.allSettled(
      [...rooms.values()].map(async (pending) => {
        const room = await pending;
        await room.shutdown();
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') dependencies.onError(result.reason);
    }
  }

  return {
    register(app, appDependencies, live) {
      live.engines.register('tldraw', handler, decode);
      registerBoardAssets(app, appDependencies, live, dependencies.repositories);
      app.addHook('onClose', close);
    },
    async applyBoardOperations(input) {
      if (!Value.Check(LiveIdempotencyKeySchema, input.idempotencyKey)) {
        throw new ShelfCoreError(
          'INVALID_REQUEST',
          'A valid board edit idempotency key is required.',
          {
            retryable: false,
          },
        );
      }
      validateOperations(input.operations);
      return (await get(input.artifactId)).apply(input);
    },
    invalidateEpoch(artifactId, epoch) {
      const pending = rooms.get(artifactId);
      if (pending !== undefined) {
        void (async () => {
          const room = await pending;
          if (room.epoch < epoch) room.close();
        })().catch(dependencies.onError);
      }
    },
    close,
  };
}
