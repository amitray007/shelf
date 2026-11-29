import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';

import { createLiveGroupingService, createLiveTicketService } from '@shelf/core';
import { createPostgresDatabase, createPostgresLiveRepositories } from '@shelf/postgres';
import Fastify from 'fastify';

// Forks use Node's TypeScript stripping. Resolve source imports that use emitted .js names.
const sourceRoot = new URL('../../src/', import.meta.url).href;
if (process.send !== undefined && process.env.TEST_YJS_CRASH_STAGE !== undefined) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL?.startsWith(sourceRoot) &&
        specifier.startsWith('.') &&
        specifier.endsWith('.js')
      ) {
        return nextResolve(specifier.replace(/\.js$/u, '.ts'), context);
      }
      return nextResolve(specifier, context);
    },
  });
}

const [
  { createLiveEngineRegistry },
  { createYjsEngine },
  { registerLiveGateway },
  { createLiveRevocations },
] = await Promise.all([
  import('../../src/live/engines.ts'),
  import('../../src/live/engines/yjs/index.ts'),
  import('../../src/live/gateway.ts'),
  import('../../src/live/revocations.ts'),
]);

const origin = 'https://shelf.test';

export async function openYjsTestServer(
  database,
  transactionStage,
  groupUpdates = false,
  options = {},
) {
  const repos = createPostgresLiveRepositories(database);
  const app = Fastify();
  const tickets = createLiveTicketService({
    now: Date.now,
    random: () => randomBytes(32).toString('base64url'),
  });
  const engines = createLiveEngineRegistry();
  const events = [];
  const revocations = createLiveRevocations();
  let settingsReads = 0;
  const grouping =
    options.grouping ??
    (groupUpdates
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
      : undefined);
  const engine = createYjsEngine({
    commitTimeoutMs: options.commitTimeoutMs,
    pacing: options.pacing ?? 'off',
    repositories: {
      ...repos,
      getSettings(artifactId) {
        settingsReads += 1;
        return options.getSettings?.(artifactId) ?? repos.getSettings(artifactId);
      },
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
    async recordUpdate(transaction, event) {
      await grouping?.recordUpdate(transaction, event);
      await options.recordUpdate?.(event);
    },
    updates: {
      async onCommittedUpdate(event) {
        events.push(event);
        await grouping?.onCommittedUpdate(event);
        await options.onCommittedUpdate?.(event);
      },
    },
  });
  engine.register(engines);
  const unsubscribe = revocations.subscribe((event) => {
    if (event.kind === 'locked') engine.lockChanged(event.id);
  });
  app.addHook('onClose', async () => {
    unsubscribe();
    await engine.drain();
  });
  await registerLiveGateway(app, {
    origin,
    engines,
    tickets,
    now: Date.now,
    preAuthConnectionLimit: 10,
    revocations,
    policy: {
      async authorize({ artifactId }) {
        const settings = await repos.getSettings(artifactId);
        return settings && { epoch: settings.epoch };
      },
    },
  });

  function mint({
    artifactId,
    epoch = 1,
    permission = 'edit',
    actorId = 'owner',
    agent = false,
    anonymous = false,
  }) {
    if (permission === 'edit') grouping?.assertWritable(artifactId);
    const authority =
      permission === 'view' || anonymous
        ? { kind: 'public', shareId: 'test', selector: 'test' }
        : {
            kind: agent ? 'access-credential' : 'human-session',
            id: actorId,
            displayName: actorId,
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
    revocations,
    settingsReads: () => settingsReads,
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
