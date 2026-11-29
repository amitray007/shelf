import { LiveIdempotencyKeySchema, type LiveTicketProof } from '@shelf/contracts';
import { AuthorizationDeniedError, ShelfCoreError } from '@shelf/core';
import type { FastifyInstance } from 'fastify';
import { Value } from 'typebox/value';

import type { ShelfAppDependencies } from '../../../app.js';
import type { LiveEngineHandler, LiveFirstMessage } from '../../engines.js';
import type { LiveRoutesOptions, MintBoardAgentTicket } from '../../routes.js';
import { connectHeadlessBoardPeer } from './agent-presence.js';
import { registerLiveAssets } from './assets.js';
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
  register(
    app: FastifyInstance,
    dependencies: ShelfAppDependencies,
    live: LiveRoutesOptions,
    mintAgentTicket: MintBoardAgentTicket,
  ): void;
  applyBoardOperations(
    input: ApplyBoardOperationsInput & { expectedEpoch?: number },
  ): Promise<BoardEditResult>;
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
  let connectAgent:
    | ((
        input: ApplyBoardOperationsInput,
        epoch: number,
      ) => ReturnType<typeof connectHeadlessBoardPeer>)
    | undefined;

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
    register(app, appDependencies, live, mintAgentTicket) {
      connectAgent = async ({ artifactId, actorId, authority, name, status }, epoch) => {
        if (authority?.actorId !== actorId) throw new AuthorizationDeniedError();
        const displayName = name ?? authority.displayName ?? 'Agent';
        const ticket = await mintAgentTicket(artifactId, epoch, authority, displayName);
        if (ticket === undefined) throw new AuthorizationDeniedError();
        const address = app.server.address();
        if (address === null || typeof address === 'string')
          throw new Error('Board presence requires a listening server.');
        const host =
          address.address === '0.0.0.0'
            ? '127.0.0.1'
            : address.address === '::'
              ? '[::1]'
              : address.family === 'IPv6'
                ? `[${address.address}]`
                : address.address;
        return connectHeadlessBoardPeer(
          `ws://${host}:${address.port}/api/v1/live/connect`,
          live.origin,
          { artifactId, engine: 'tldraw', ticket },
          actorId,
          displayName,
          status ?? 'Editing the board',
        );
      };
      live.engines.register('tldraw', handler, decode);
      registerLiveAssets(app, appDependencies, live, dependencies.repositories, true);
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
      const room = await get(input.artifactId);
      if (input.expectedEpoch !== undefined && room.epoch !== input.expectedEpoch)
        throw boardConflict('The board epoch changed.');
      const open = connectAgent;
      if (open === undefined) throw new AuthorizationDeniedError();
      return room.apply(input, () => open(input, room.epoch));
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
