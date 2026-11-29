import { InMemorySyncStorage, type RoomSnapshot, TLSocketRoom } from '@tldraw/sync-core';
import { createTLSchema, type TLRecord } from '@tldraw/tlschema';
import type { FastifyBaseLogger } from 'fastify';
import { type ColumnType, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

const SAVE_DELAY_MS = 250;
const MAX_SAVE_WAIT_MS = 1_000;
const IDLE_MS = 60_000;

interface Database {
  board_rooms: {
    board_id: string;
    snapshot: ColumnType<RoomSnapshot, string, string>;
    saved_at: Date;
  };
}

export const boardSchema = createTLSchema();

export function openBoardSnapshot(snapshot?: RoomSnapshot, onLastSessionRemoved?: () => void) {
  const storage = new InMemorySyncStorage<TLRecord>({ snapshot });
  const room = new TLSocketRoom({
    schema: boardSchema,
    storage,
    onSessionRemoved(_room, { numSessionsRemaining }) {
      if (numSessionsRemaining === 0) onLastSessionRemoved?.();
    },
  });
  return { room, storage };
}

interface ActiveBoard extends ReturnType<typeof openBoardSnapshot> {
  unsubscribe: () => void;
  savedClock: number;
  saving?: Promise<void>;
  saveTimer?: ReturnType<typeof setTimeout>;
  dirtySince?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export async function createRoomRegistry(connectionString: string, log: FastifyBaseLogger) {
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
  });
  await db.schema
    .createTable('board_rooms')
    .ifNotExists()
    .addColumn('board_id', 'text', (column) => column.primaryKey())
    .addColumn('snapshot', 'jsonb', (column) => column.notNull())
    .addColumn('saved_at', 'timestamptz', (column) => column.notNull())
    .execute();

  const boards = new Map<string, Promise<ActiveBoard>>();
  let closing = false;

  function flush(id: string, board: ActiveBoard): Promise<void> {
    if (board.saving) return board.saving;

    const clock = board.storage.getClock();
    if (clock === board.savedClock) return Promise.resolve();

    const value = {
      board_id: id,
      snapshot: JSON.stringify(board.storage.getSnapshot()),
      saved_at: new Date(),
    };
    board.saving = db
      .insertInto('board_rooms')
      .values(value)
      .onConflict((conflict) => conflict.column('board_id').doUpdateSet(value))
      .execute()
      .then(() => {
        board.savedClock = clock;
      })
      .finally(() => {
        board.saving = undefined;
      });
    return board.saving;
  }

  function scheduleSave(id: string, board: ActiveBoard) {
    if (closing || board.saving || board.storage.getClock() === board.savedClock) return;

    const now = performance.now();
    board.dirtySince ??= now;
    clearTimeout(board.saveTimer);
    const delay = Math.max(0, Math.min(SAVE_DELAY_MS, board.dirtySince + MAX_SAVE_WAIT_MS - now));
    board.saveTimer = setTimeout(async () => {
      board.saveTimer = undefined;
      board.dirtySince = undefined;
      try {
        await flush(id, board);
      } catch (err) {
        log.error({ err, boardId: id }, 'Could not persist board');
      } finally {
        scheduleSave(id, board);
      }
    }, delay);
  }

  function scheduleIdle(id: string, board: ActiveBoard) {
    clearTimeout(board.idleTimer);
    board.idleTimer = undefined;
    if (closing || board.room.getNumActiveSessions() > 0) return;

    const timer = setTimeout(async () => {
      try {
        await flush(id, board);
        // Access during the database write invalidates this eviction.
        if (board.idleTimer !== timer || board.room.getNumActiveSessions() > 0) return;
        if (board.storage.getClock() !== board.savedClock) {
          scheduleIdle(id, board);
          return;
        }
        clearTimeout(board.saveTimer);
        board.unsubscribe();
        board.room.close();
        boards.delete(id);
        log.info({ boardId: id }, 'Unloaded idle board');
      } catch (err) {
        log.error({ err, boardId: id }, 'Could not flush idle board');
        if (board.idleTimer === timer) scheduleIdle(id, board);
      }
    }, IDLE_MS);
    board.idleTimer = timer;
  }

  async function load(id: string): Promise<ActiveBoard> {
    const row = await db
      .selectFrom('board_rooms')
      .select('snapshot')
      .where('board_id', '=', id)
      .executeTakeFirst();
    const { room, storage } = openBoardSnapshot(row?.snapshot, () => {
      log.info({ boardId: id }, 'Last board session removed');
      scheduleIdle(id, board);
    });
    const board: ActiveBoard = {
      room,
      storage,
      savedClock: row?.snapshot.documentClock ?? row?.snapshot.clock ?? storage.getClock(),
      unsubscribe: storage.onChange(() => scheduleSave(id, board)),
    };
    scheduleSave(id, board);
    log.info({ boardId: id, restored: !!row }, 'Loaded board');
    return board;
  }

  return {
    async get(id: string) {
      let pending = boards.get(id);
      if (!pending) {
        pending = load(id).catch((err) => {
          boards.delete(id);
          throw err;
        });
        boards.set(id, pending);
      }
      const board = await pending;
      scheduleIdle(id, board);
      return board;
    },
    async close() {
      closing = true;
      try {
        const closed = await Promise.allSettled(
          Array.from(boards, async ([id, pending]) => {
            const board = await pending;
            clearTimeout(board.idleTimer);
            board.idleTimer = undefined;
            clearTimeout(board.saveTimer);
            board.unsubscribe();
            board.room.close();
            // Retry the latest snapshot once if the background write failed.
            await board.saving?.catch(() => undefined);
            await flush(id, board);
          }),
        );
        const failure = closed.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      } finally {
        await db.destroy();
      }
    },
  };
}
