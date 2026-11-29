import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { issueTicket, makeClient } from './client.ts';
import { openDatabase } from './database.ts';
import { createSpike, directEdit, type TicketClaims } from './server.ts';

type Command = { type: 'sample' } | { type: 'edit'; documentName: string; value: string };
type Sample = { rss: number; heapUsed: number; documents: number };

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to a disposable PostgreSQL 17 database');

if (process.argv[2] === '--server') {
  const { app, engine } = await createSpike({ connectionString: databaseUrl });
  process.once('SIGTERM', () => void app.close().finally(() => process.disconnect()));
  process.on('message', async (command: Command) => {
    if (command.type === 'sample') {
      const { rss, heapUsed } = process.memoryUsage();
      process.send?.({ rss, heapUsed, documents: engine.getDocumentsCount() });
    } else {
      const started = process.hrtime.bigint();
      await directEdit(engine, command.documentName, 'agent', command.value);
      process.send?.(started.toString());
    }
  });
  const address = await app.listen({ host: '127.0.0.1', port: Number(process.argv[3]) });
  process.send?.(address);
} else {
  await measure(databaseUrl);
}

async function waitFor(description: string, predicate: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 10_000;
  while (!(await predicate())) {
    if (performance.now() >= deadline) throw new Error(`Timed out awaiting ${description}`);
    await sleep(10);
  }
}

async function receive<T>(child: ChildProcess) {
  const completed = new AbortController();
  const signal = AbortSignal.any([completed.signal, AbortSignal.timeout(10_000)]);
  try {
    const result = await Promise.race([
      once(child, 'message', { signal }),
      once(child, 'exit', { signal }).then(([code, signal]) => {
        throw new Error(`Server exited while replying (${code ?? signal})`);
      }),
    ]);
    return result[0] as T;
  } finally {
    completed.abort();
  }
}

async function request<T>(child: ChildProcess, command: Command) {
  const result = receive<T>(child);
  child.send(command);
  return result;
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  child.kill('SIGTERM');
  const [code, signal] = await exit;
  assert.equal(code, 0, `server exited with ${signal ?? code}`);
}

function mib(bytes: number) {
  return +(bytes / 1024 ** 2).toFixed(2);
}

function percentile(values: number[], fraction: number) {
  const ordered = values.toSorted((a, b) => a - b);
  const value = ordered[Math.ceil(ordered.length * fraction) - 1];
  return +value.toFixed(2);
}

async function measuresMemory(child: ChildProcess, expected: number) {
  const samples: Sample[] = [];
  for (let i = 0; i < 5; i++) {
    const sample = await request<Sample>(child, { type: 'sample' });
    assert.equal(sample.documents, expected);
    samples.push(sample);
    await sleep(100);
  }
  return {
    rssMiB: mib(
      percentile(
        samples.map((sample) => sample.rss),
        0.5,
      ),
    ),
    heapUsedMiB: mib(
      percentile(
        samples.map((sample) => sample.heapUsed),
        0.5,
      ),
    ),
  };
}

async function measure(connectionString: string) {
  const db = openDatabase(connectionString);
  const prefix = `bench-${randomUUID()}`;
  const clients: ReturnType<typeof makeClient>[] = [];
  let child: ChildProcess | undefined;
  let address: string;

  async function launch(port = 0) {
    child = fork(fileURLToPath(import.meta.url), ['--server', String(port)]);
    address = await receive<string>(child);
    return { child, address };
  }

  async function join(
    name: string,
    actorId: string,
    mode: 'fresh' | 'fixed',
    permission: TicketClaims['permission'] = 'edit',
  ) {
    const claim = { documentName: name, actorId, permission };
    const freshToken = async () => (await issueTicket(address, claim)).token;
    const client = makeClient(address, name, mode === 'fixed' ? await freshToken() : freshToken);
    clients.push(client);
    void client.start();
    await waitFor(`sync for ${actorId}`, () => client.provider.synced);
    return client;
  }

  try {
    const { child: original, address: originalAddress } = await launch();
    const baseline = await measuresMemory(original, 0);
    const firstName = `${prefix}-0`;
    const expectedPayload = randomBytes(38_400).toString('base64');
    for (let start = 0; start < 100; start += 10) {
      await Promise.all(
        Array.from({ length: 10 }, async (_, offset) => {
          const index = start + offset;
          const editor = await join(`${prefix}-${index}`, `editor-${index}`, 'fresh');
          const payload = index === 0 ? expectedPayload : randomBytes(38_400).toString('base64');
          editor.content.set('payload', payload);
        }),
      );
    }

    const loads = () =>
      db
        .selectFrom('live_state')
        .select(({ fn }) => fn<number>('octet_length', ['state']).as('bytes'))
        .where('document_name', 'like', `${prefix}-%`)
        .execute();
    await waitFor('100 PostgreSQL Yjs snapshots', async () => (await loads()).length === 100);
    const stateSizes = (await loads()).map(({ bytes }) => bytes);
    assert.ok(stateSizes.every((bytes) => bytes >= 51_200 && bytes < 52_000));
    const loaded = await measuresMemory(original, 100);

    const fresh = clients.find((client) => client.provider.configuration.name === firstName);
    assert.ok(fresh);
    const fixed = await join(firstName, 'fixed', 'fixed');
    const latencies: number[] = [];
    for (let i = 0; i < 30; i++) {
      const value = `sample-${i}`;
      const arrivals = [fresh, fixed].map(
        (client) =>
          new Promise<bigint>((resolve, reject) => {
            const deadline = setTimeout(() => {
              client.content.unobserve(listener);
              reject(new Error(`Direct edit ${value} did not arrive`));
            }, 3_000);
            const listener = () => {
              if (client.content.get('agent') !== value) return;
              const received = process.hrtime.bigint();
              client.content.unobserve(listener);
              clearTimeout(deadline);
              resolve(received);
            };
            client.content.observe(listener);
          }),
      );
      const [timestamp, ...received] = await Promise.all([
        request<string>(original, { type: 'edit', documentName: firstName, value }),
        ...arrivals,
      ]);
      latencies.push(...received.map((at) => Number(at - BigInt(timestamp)) / 1e6));
    }

    for (const client of clients.filter((item) => item !== fresh && item !== fixed))
      client.destroy();
    clients.splice(0, clients.length, fresh, fixed);
    const port = Number(new URL(originalAddress).port);
    await stop(original);
    await waitFor(
      'old sockets to disconnect',
      () => !fresh.provider.synced && !fixed.provider.synced,
    );

    let freshSyncedAt: number | undefined;
    let denialAt: number | undefined;
    let denialReason: string | undefined;
    fresh.provider.on('synced', () => {
      freshSyncedAt = performance.now();
    });
    fixed.provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      denialAt = performance.now();
      denialReason = reason;
      fixed.transport.disconnect();
    });
    const restart = performance.now();
    const { child: restarted } = await launch(port);
    const listening = performance.now();
    await waitFor('reconnect with a refreshed ticket', () => freshSyncedAt !== undefined);
    await waitFor('old ticket rejection', () => denialAt !== undefined);
    assert.ok(freshSyncedAt !== undefined && denialAt !== undefined);
    assert.equal(denialReason, 'Invalid ticket');
    assert.equal(fixed.provider.synced, false);
    const observer = await join(firstName, 'new-client', 'fresh', 'view');
    const durable = { payload: expectedPayload, agent: 'sample-29' };
    assert.deepEqual(observer.content.toJSON(), durable);

    await db.transaction().execute(async (transaction) => {
      // Keep the UPDATE from committing while the peers exchange a new edit.
      await transaction
        .selectFrom('live_state')
        .select('document_name')
        .where('document_name', '=', firstName)
        .forUpdate()
        .executeTakeFirstOrThrow();
      fresh.content.set('volatile', 'visible before commit');
      await waitFor(
        'broadcast and sync acknowledgement while PostgreSQL is locked',
        () =>
          observer.content.get('volatile') === 'visible before commit' &&
          !fresh.provider.hasUnsyncedChanges,
      );
      const exit = once(restarted, 'exit', { signal: AbortSignal.timeout(10_000) });
      restarted.kill('SIGKILL');
      const [, signal] = await exit;
      assert.equal(signal, 'SIGKILL');
      for (const client of clients.splice(0)) client.destroy();
    });
    await launch(port);
    const recovered = await join(firstName, 'post-crash-client', 'fresh', 'view');
    assert.deepEqual(recovered.content.toJSON(), durable);

    console.log(
      JSON.stringify(
        {
          empty: baseline,
          loaded,
          documents: 100,
          stateBytes: [Math.min(...stateSizes), Math.max(...stateSizes)],
          directEditMs: {
            samples: latencies.length,
            p50: percentile(latencies, 0.5),
            p95: percentile(latencies, 0.95),
            max: percentile(latencies, 1),
          },
          restarted: {
            processStartupMs: +(listening - restart).toFixed(2),
            freshTicketSyncedMsAfterListening: +(freshSyncedAt - listening).toFixed(2),
            oldTicketDeniedMsAfterListening: +(denialAt - listening).toFixed(2),
            emptyClientRecoveredPayload: true,
          },
          acknowledgedUncommittedEditLostAfterSigkill: true,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const client of clients) client.destroy();
    try {
      if (child) await stop(child);
      await db.deleteFrom('live_state').where('document_name', 'like', `${prefix}-%`).execute();
    } finally {
      await db.destroy();
    }
  }
}
