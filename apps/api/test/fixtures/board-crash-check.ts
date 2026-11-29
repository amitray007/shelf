import { fork } from 'node:child_process';
import { once } from 'node:events';

import { PageRecordType } from '@tldraw/tlschema';
import type { Pool } from 'pg';
import { expect, vi } from 'vitest';
import { WebSocket } from 'ws';

import { boardSchema } from '../../src/live/engines/tldraw/snapshot.js';

interface PeerEvent {
  type: string;
  data?: PeerEvent[] | { type: string };
  diff?: Record<string, unknown>;
  clientClock?: number;
}

async function runServer(connectionString: string, root: string, port: number, artifactId: string) {
  const child = fork(new URL('board-crash-server.mjs', import.meta.url), [root, String(port)], {
    env: { ...process.env, SHELF_BOARD_TEST_DATABASE_URL: connectionString },
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  let socket: WebSocket | undefined;
  const kill = async () => {
    socket?.terminate();
    child.kill('SIGKILL');
    await exited;
  };
  try {
    const [ready] = await Promise.race([
      once(child, 'message') as Promise<[{ origin?: string; error?: string }]>,
      exited.then(() => {
        throw new Error('Crash test server exited during startup.');
      }),
    ]);
    const { origin } = ready;
    if (origin === undefined) throw new Error(ready.error ?? 'Crash test server failed to start.');
    const response = await fetch(`${origin}/api/v1/live/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactId, engine: 'tldraw', permission: 'edit' }),
    });
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };
    const peer = new WebSocket(`${origin.replace('http:', 'ws:')}/api/v1/live/connect`, { origin });
    socket = peer;
    const events: PeerEvent[] = [];
    peer.on('message', (data) => {
      const event = JSON.parse(data.toString()) as PeerEvent;
      events.push(event);
      if (event.type === 'data' && Array.isArray(event.data)) events.push(...event.data);
    });
    await once(peer, 'open');
    peer.send(
      JSON.stringify({
        type: 'connect',
        connectRequestId: 'connect',
        lastServerClock: -1,
        protocolVersion: 8,
        schema: boardSchema.serialize(),
        engine: 'tldraw',
        artifactId,
        ticket,
      }),
    );
    await vi.waitFor(() => expect(events[0]?.type).toBe('connect'));
    return { peer, events, kill };
  } catch (error) {
    await kill();
    throw error;
  }
}

export async function checkBoardCrashRecovery(input: {
  connectionString: string;
  root: string;
  artifactId: string;
  pg: Pool;
  port(): Promise<number>;
}) {
  const { connectionString, root, pg, artifactId, port } = input;
  const boot = async () => runServer(connectionString, root, await port(), artifactId);
  const page = PageRecordType.create({
    id: PageRecordType.createId('crash-page'),
    name: 'Crash check',
    index: 'a3' as never,
  });
  const push = (peer: WebSocket) =>
    peer.send(
      JSON.stringify({
        type: 'push',
        clientClock: 1,
        diff: { [page.id]: ['put', page] },
      }),
    );

  const before = await boot();
  const lock = await pg.connect();
  try {
    await lock.query('begin');
    await lock.query('select 1 from shelf_artifacts where artifact_id = $1 for update', [
      artifactId,
    ]);
    push(before.peer);
    await vi.waitFor(() =>
      expect(
        before.events.some(({ type, clientClock }) => type === 'push_result' && clientClock === 1),
      ).toBe(true),
    );
    expect(before.events.some(isSaved)).toBe(false);
  } finally {
    // Keep the artifact row locked until the API process is dead.
    await before.kill();
    await lock.query('rollback');
    lock.release();
  }

  const after = await boot();
  try {
    expect(after.events[0]?.diff).not.toHaveProperty(page.id);
    const startedAt = performance.now();
    push(after.peer);
    await vi.waitFor(() => expect(after.events.some(isSaved)).toBe(true));
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  } finally {
    await after.kill();
  }

  const reloaded = await boot();
  try {
    expect(reloaded.events[0]?.diff).toHaveProperty(page.id, ['put', page]);
  } finally {
    await reloaded.kill();
  }
}

function isSaved({ type, data }: PeerEvent): boolean {
  return type === 'custom' && !Array.isArray(data) && data?.type === 'saved';
}
