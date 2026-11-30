import { join } from 'node:path';
import Fastify from 'fastify';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '@shelf/postgres';
import {
  Doc,
  XmlElement,
  XmlText,
  createRelativePositionFromTypeIndex,
  encodeStateAsUpdate,
} from 'yjs';

import { liveDocField, liveImageAssets } from '@shelf/core/live/doc';
import { createLiveEngineRegistry } from '../../dist/live/engines.js';
import { createYjsEngine } from '../../dist/live/engines/yjs/index.js';
import { registerLiveRoutes } from '../../dist/live/routes.js';
import { registerErrorHandler } from '../../dist/plugins/errors.js';
import { registerWebApp } from '../../dist/web-app.js';

const origin = 'http://127.0.0.1:43881';
const artifactId = 'art_0000000000000000000000';
const workspaceId = 'workspace';
const installationId = 'installation';
const selector = 'DOCVISITOR01';
const shareId = 'shr_0000000000000000000000';
const databaseUrl = process.env.SHELF_TEST_LIVE_DOC_DATABASE;
if (!databaseUrl || !new URL(databaseUrl).pathname.startsWith('/shelf_u7b_')) {
  throw new Error('Use a disposable shelf_u7b_ database.');
}

const database = createPostgresDatabase({ connectionString: databaseUrl });
const repos = createPostgresLiveRepositories(database);
const app = Fastify();

function state(text) {
  const ydoc = new Doc();
  const paragraph = new XmlElement('paragraph');
  paragraph.setAttribute('id', 'summary');
  const body = new XmlText();
  body.insert(0, text);
  paragraph.insert(0, [body]);
  ydoc.getXmlFragment(liveDocField).insert(0, [paragraph]);
  const bytes = encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return bytes;
}

await migratePostgresToLatest(database);
await database
  .insertInto('shelf_artifacts')
  .values({
    artifact_id: artifactId,
    name: 'Live doc browser fixture',
    kind: 'live',
    workspace_id: workspaceId,
    installation_id: installationId,
  })
  .onConflict((conflict) => conflict.column('artifact_id').doNothing())
  .execute();
if (!(await repos.getSettings(artifactId))) {
  await repos.initialize({
    artifactId,
    editMode: 'open',
    liveType: 'doc',
    engineVersion: '1',
    state: state('Original summary'),
  });
}

const share = {
  artifactId,
  shareId,
  publicCode: selector,
  accessType: 'public',
  installationId,
  workspaceId,
  target: { mode: 'latest' },
  revokedAt: null,
  expiresAt: null,
};
let held;
let entered = false;
let tickets = 0;
const engines = createLiveEngineRegistry();
const engine = createYjsEngine({
  async captureImages(doc, sources) {
    const key = sources.get('/fixture-pixel.png');
    if (key !== undefined) liveImageAssets(doc).set(key, 'a'.repeat(64));
    return {
      register: async () => new Set(),
      discard: async () => undefined,
      discardAfterFailure: async () => undefined,
    };
  },
  repositories: {
    ...repos,
    async transaction(id, work) {
      return repos.transaction(id, async (transaction) => {
        const result = await work(transaction);
        if (held) {
          entered = true;
          await held.promise;
        }
        return result;
      });
    },
  },
  recordUpdate: async () => undefined,
  updates: { onCommittedUpdate: async () => undefined },
});
engine.register(engines);
registerErrorHandler(app);
await registerLiveRoutes(
  app,
  {
    authenticator: {
      async authenticateLive(request) {
        const actorId = request.headers['x-fixture-actor'];
        if (typeof actorId !== 'string') return undefined;
        return {
          actorId,
          id: actorId,
          displayName: actorId,
          kind: actorId === 'Release bot' ? 'access-credential' : 'human-session',
          installationId,
          isActive: async () => true,
        };
      },
    },
    authorizer: { authorize: async () => undefined },
    shareRepository: {
      async findShareByPublicCode(code) {
        return code === selector ? share : undefined;
      },
    },
  },
  {
    engines,
    origin,
    artifacts: {
      async findActiveLiveArtifact(id) {
        if (id !== artifactId) return undefined;
        const settings = await repos.getSettings(id);
        return settings && { ...settings, artifactId, installationId, workspaceId, engine: 'yjs' };
      },
      mayEdit: async () => true,
    },
  },
);
app.addHook('onResponse', async (request, reply) => {
  if (request.url.endsWith('/live/tickets') && reply.statusCode === 200) tickets += 1;
});
app.get('/health', async () => ({ ready: true }));
app.get('/api/v1/dashboard/session', async () => ({
  apiVersion: 'v1',
  actorId: 'owner',
  canManageSettings: false,
  workspaces: [{ workspaceId, actions: ['revision.read'] }],
}));
app.get('/api/v1/artifacts/:id', async () => ({
  artifactId,
  workspaceId,
  name: 'Live doc browser fixture',
  kind: 'live',
  liveType: 'doc',
}));
app.post('/test/hold', async () => {
  held = Promise.withResolvers();
  entered = false;
  return {};
});
app.post('/test/release', async () => {
  held?.resolve();
  held = undefined;
  return {};
});
app.get('/test/status', async () => ({
  entered,
  tickets,
}));
async function restore(request) {
  const settings = await repos.getSettings(artifactId);
  const epoch = await repos.bumpEpoch({
    artifactId,
    epoch: settings.epoch,
    state: state(request.body?.text ?? 'Restored summary'),
  });
  engine.epochChanged({ artifactId, epoch });
  return { epoch };
}
app.route({ method: 'POST', url: '/test/restore', handler: restore });
app.post('/test/disconnect', async () => {
  for (const socket of app.websocketServer.clients) socket.close(1012);
  return {};
});

function textBlock(document) {
  return document.getXmlFragment(liveDocField).get(0).get(0);
}

app.post('/test/agent', async () => {
  const { epoch } = await repos.getSettings(artifactId);
  return engine.runAgentSession({
    artifactId,
    epoch,
    actorId: 'Release bot',
    idempotencyKey: `browser-${epoch}`,
    requestHash: 'browser-fixture',
    name: 'Release bot',
    status: 'Updating the summary',
    origin,
    loopbackUrl: `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
    async mintTicket() {
      const reply = await app.inject({
        method: 'POST',
        url: '/api/v1/live/tickets',
        headers: { 'x-fixture-actor': 'Release bot' },
        payload: { artifactId, engine: 'yjs', permission: 'edit' },
      });
      return reply.json().ticket;
    },
    steps: Array.from({ length: 24 }, (_, index) => ({
      matches: (document) => textBlock(document) instanceof XmlText,
      apply(document) {
        const text = textBlock(document);
        text.insert(text.length, index === 0 ? ' Agent:' : ' ok');
      },
      cursor(document) {
        const text = textBlock(document);
        return {
          anchor: createRelativePositionFromTypeIndex(text, 2),
          head: createRelativePositionFromTypeIndex(text, 4),
        };
      },
    })),
  });
});

const webRoot = join(import.meta.dirname, '../../../web/dist');
await registerWebApp(app, { root: webRoot });
app.get('/test/share/:selector', async (request, reply) => {
  if (request.params.selector !== selector) return reply.code(404).send();
  return reply.sendFile('src/live/editors/doc/testing/visitor.html', webRoot);
});
await app.listen({ host: '127.0.0.1', port: 43881 });
