import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { MessageType, type onMessageParameters } from '@hocuspocus/provider';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { issueTicket, makeClient, postJson } from './client.ts';
import {
  connectPath,
  createSpike,
  directEdit,
  revokePath,
  snapshot,
  type TicketClaims,
} from './server.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to a disposable PostgreSQL 17 database');
const connectionString = databaseUrl;

const poll = { timeout: 3_000, interval: 10 };

describe.each(['plugin', 'raw'] as const)('%s attach', (attach) => {
  let spike: Awaited<ReturnType<typeof createSpike>>;
  let address: string;
  let documentName: string;
  let time: number;
  const clients: ReturnType<typeof makeClient>[] = [];

  async function start(port = 0) {
    spike = await createSpike({ connectionString, attach, now: () => time });
    spike.app.addHook('preHandler', async (request, reply) => {
      if (request.url === connectPath && request.headers['x-test-deny'] === 'yes') {
        return reply.code(403).send();
      }
    });
    address = await spike.app.listen({ host: '127.0.0.1', port });
  }

  beforeEach(async () => {
    time = Date.now();
    documentName = randomUUID();
    await start();
  });

  afterEach(async () => {
    try {
      for (const client of clients.splice(0)) client.destroy();
    } finally {
      await spike?.app.close();
    }
  });

  function spawn(name: string, token: string) {
    const client = makeClient(address, name, token);
    clients.push(client);
    return client;
  }

  async function ticket(
    actorId: string,
    permission: TicketClaims['permission'],
    name = documentName,
  ) {
    return issueTicket(address, { actorId, permission, documentName: name });
  }

  async function connect(
    actorId: string,
    permission: TicketClaims['permission'],
    name = documentName,
  ) {
    const { token } = await ticket(actorId, permission, name);
    const client = spawn(name, token);
    await client.start();
    await expect.poll(() => client.provider.synced, poll).toBe(true);
    return client;
  }

  async function expectDenied(token: string, name = documentName) {
    const client = spawn(name, token);
    const failures: string[] = [];
    client.provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      failures.push(reason);
    });
    await client.start();
    await expect.poll(() => failures, poll).toEqual(['Invalid ticket']);
    expect(client.provider.isAuthenticated).toBe(false);
    expect(client.provider.synced).toBe(false);
  }

  it('shares its HTTP listener and rejects upgrades on a non-WebSocket route', async () => {
    const response = await fetch(`${address}/health`);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect((await fetch(address + connectPath)).status).toBe(426);

    const wrong = new WebSocket(`${address.replace(/^http:/, 'ws:')}/health`);
    // The plugin closes some registered HTTP routes after the upgrade; raw rejects before it.
    const outcome = new Promise<string>((resolve) => {
      wrong.on('error', (error) => resolve(error.message));
      wrong.on('close', (code) => resolve(`closed ${code}`));
    });
    expect(await outcome).toBe(
      attach === 'plugin' ? 'closed 1005' : 'Unexpected server response: 404',
    );

    const guarded = new WebSocket(address.replace(/^http:/, 'ws:') + connectPath, {
      headers: { 'x-test-deny': 'yes' },
    });
    try {
      if (attach === 'plugin') {
        const [error] = await once(guarded, 'error');
        expect(error.message).toBe('Unexpected server response: 403');
      } else {
        await once(guarded, 'open');
      }
    } finally {
      guarded.terminate();
    }
  });

  it('converges two edit clients', async () => {
    const alice = await connect('alice', 'edit');
    const bob = await connect('bob', 'edit');
    alice.content.set('city', 'Bergen');
    bob.content.set('temperatureC', 12);
    const expected = { city: 'Bergen', temperatureC: 12 };
    await expect.poll(() => alice.content.toJSON(), poll).toEqual(expected);
    await expect.poll(() => bob.content.toJSON(), poll).toEqual(expected);
  });

  it('receives updates as a viewer and rejects viewer writes at the server', async () => {
    const viewer = await connect('reader', 'view');
    const editor = await connect('writer', 'edit');
    expect(viewer.provider.authorizedScope).toBe('readonly');
    const statuses: number[] = [];
    viewer.provider.on('message', ({ message }: onMessageParameters) => {
      message.readVarString();
      if (message.readVarUint() === MessageType.SyncStatus) statuses.push(message.readVarUint());
    });
    viewer.content.set('injected', 'unauthorized');
    await expect.poll(() => statuses, poll).toContain(0);
    editor.content.set('safe', 'approved');
    await expect.poll(() => viewer.content.get('safe'), poll).toBe('approved');
    expect(editor.content.toJSON()).toEqual({ safe: 'approved' });
    expect((await snapshot(spike.engine, documentName)).json).toEqual({ safe: 'approved' });
  });

  it('accepts a ticket before the expiry boundary and rejects one at 60 seconds', async () => {
    const usable = await ticket('alice', 'edit');
    const expired = await ticket('bob', 'edit');
    expect(expired.expiresIn).toBe(60);
    time += 59_999;
    const client = spawn(documentName, usable.token);
    await client.start();
    await expect.poll(() => client.provider.synced, poll).toBe(true);
    time += 1;
    await expectDenied(expired.token);
  });

  it('rejects reuse of a consumed ticket on a second socket', async () => {
    const { token } = await ticket('alice', 'edit');
    const client = spawn(documentName, token);
    await client.start();
    await expect.poll(() => client.provider.synced, poll).toBe(true);
    await expectDenied(token);
  });

  it('rejects a ticket for another document', async () => {
    const { token } = await ticket('alice', 'edit');
    await expectDenied(token, randomUUID());
  });

  it('closes every socket of the revoked actor within 5 seconds and blocks unused tickets', async () => {
    const first = await connect('alice', 'edit');
    const second = await connect('alice', 'view', randomUUID());
    const other = await connect('bob', 'edit');
    const pending = await ticket('alice', 'edit');
    const firstSocket = first.transport.webSocket;
    const secondSocket = second.transport.webSocket;
    if (!(firstSocket instanceof WebSocket) || !(secondSocket instanceof WebSocket)) {
      throw new Error('Expected two connected ws sockets');
    }
    const firstClosed = once(firstSocket, 'close');
    const secondClosed = once(secondSocket, 'close');
    const start = performance.now();
    const response = await postJson(address + revokePath, { actorId: 'alice' });
    expect(await response.json()).toEqual({ revoked: 'alice' });
    await Promise.all([firstClosed, secondClosed]);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(other.provider.synced).toBe(true);
    await expectDenied(pending.token);
    await expect(ticket('alice', 'edit')).rejects.toThrow('Ticket issuance failed (403)');
  }, 5_000);

  it('broadcasts a direct-connection edit to both clients', async () => {
    const alice = await connect('alice', 'edit');
    const viewer = await connect('reader', 'view');
    await directEdit(spike.engine, documentName, 'summary', 'Two harbors');
    await expect.poll(() => alice.content.get('summary'), poll).toBe('Two harbors');
    await expect.poll(() => viewer.content.get('summary'), poll).toBe('Two harbors');
  });

  it('restores content after a server restart into a fresh client', async () => {
    const original = await connect('alice', 'edit');
    original.content.set('story', 'The train arrived at dawn');
    const witness = await connect('bob', 'view');
    expect(witness.content.get('story')).toBe('The train arrived at dawn');
    const port = Number(new URL(address).port);
    await spike.app.close();
    await start(port);
    const fresh = await connect('carol', 'edit');
    expect(fresh.content.toJSON()).toEqual({ story: 'The train arrived at dawn' });
  });

  it('rebuilds a fresh Y.Doc with content identical to the sealed JSON', async () => {
    const client = await connect('alice', 'edit');
    client.content.set('nested', { status: 'approved', counts: [2, 3, 5] });
    client.content.set('removed', 'temporary');
    client.content.delete('removed');
    const observer = await connect('bob', 'view');
    const expected = { nested: { status: 'approved', counts: [2, 3, 5] } };
    expect(observer.content.toJSON()).toEqual(expected);
    const sealed = await snapshot(spike.engine, documentName);
    const restored = new Y.Doc();
    try {
      Y.applyUpdate(restored, sealed.update);
      expect(sealed.json).toEqual(expected);
      expect(restored.getMap('content').toJSON()).toEqual(expected);
    } finally {
      restored.destroy();
    }
  });
});
