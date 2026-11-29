import { randomBytes } from 'node:crypto';

import { createLiveGroupingService, createLiveTicketService } from '@shelf/core';
import { createPostgresDatabase, createPostgresLiveRepositories } from '@shelf/postgres';
import Fastify from 'fastify';

import { createLiveEngineRegistry } from '../../dist/live/engines.js';
import { createYjsEngine } from '../../dist/live/engines/yjs/index.js';
import { registerLiveGateway } from '../../dist/live/gateway.js';
import { createLiveRevocations } from '../../dist/live/revocations.js';

const origin = 'https://shelf.test';

export async function openYjsTestServer(database, transactionStage, groupUpdates = false) {
  const repos = createPostgresLiveRepositories(database);
  const app = Fastify();
  const tickets = createLiveTicketService({
    now: Date.now,
    random: () => randomBytes(32).toString('base64url'),
  });
  const engines = createLiveEngineRegistry();
  const events = [];
  const grouping = groupUpdates
    ? createLiveGroupingService({
        repositories: repos,
        sealer: {
          seal() {
            throw new Error('The journal fixture does not seal revisions.');
          },
        },
        now: () => new Date(),
        schedule: () => () => undefined,
        onError: (error) => {
          throw error;
        },
      })
    : undefined;
  const engine = createYjsEngine({
    repositories: {
      ...repos,
      async transaction(artifactId, work) {
        const result = await repos.transaction(artifactId, async (transaction) => {
          const value = await work(transaction);
          await transactionStage?.('before');
          return value;
        });
        await transactionStage?.('after');
        return result;
      },
    },
    recordUpdate: async (transaction, event) => grouping?.recordUpdate(transaction, event),
    updates: {
      async onCommittedUpdate(event) {
        events.push(event);
        await grouping?.onCommittedUpdate(event);
      },
    },
  });
  engine.register(engines);
  await registerLiveGateway(app, {
    origin,
    engines,
    tickets,
    now: Date.now,
    preAuthConnectionLimit: 10,
    revocations: createLiveRevocations(),
    policy: {
      async authorize({ artifactId }) {
        const settings = await repos.getSettings(artifactId);
        return settings && { epoch: settings.epoch };
      },
    },
  });

  function mint({ artifactId, epoch = 1, permission = 'edit', actorId = 'owner', agent = false }) {
    const authority =
      permission === 'view'
        ? { kind: 'public', shareId: 'test', selector: 'test' }
        : {
            kind: agent ? 'access-credential' : 'human-session',
            id: actorId,
            actorId,
            installationId: 'installation',
            isActive: () => Promise.resolve(true),
          };
    return tickets.mint({ artifactId, epoch, engine: 'yjs', permission, authority }).ticket;
  }

  app.post('/test-ticket', async ({ body }) => ({ ticket: mint(body) }));
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    app,
    engine,
    repos,
    events,
    mint,
    address,
    origin,
    url: `${address.replace('http:', 'ws:')}/api/v1/live/connect`,
  };
}

if (process.send !== undefined && process.env.TEST_YJS_CRASH_STAGE !== undefined) {
  const database = createPostgresDatabase({ connectionString: process.env.TEST_YJS_DATABASE });
  const { address } = await openYjsTestServer(
    database,
    async (stage) => {
      if (stage === process.env.TEST_YJS_CRASH_STAGE) {
        process.send(stage);
        await new Promise(() => {});
      }
    },
    true,
  );
  process.send(address);
}
