import { join } from 'node:path';
import Fastify from 'fastify';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '@shelf/postgres';
import { Doc, XmlElement, XmlText, encodeStateAsUpdate } from 'yjs';

import { liveSlidesField } from '@shelf/core/live/slides';
import { createSlidesAdapter } from '../../../../dist/live/slides/adapter.js';
import { createLiveEngineRegistry } from '../../../../dist/live/engines.js';
import { createYjsEngine } from '../../../../dist/live/engines/yjs/index.js';
import { registerLiveRoutes } from '../../../../dist/live/routes.js';
import { registerErrorHandler } from '../../../../dist/plugins/errors.js';
import { registerWebApp } from '../../../../dist/web-app.js';

const origin = 'http://127.0.0.1:43890';
const artifactId = 'art_0000000000000000000000';
const workspaceId = 'workspace';
const installationId = 'installation';
const selector = 'SLIDEVISIT01';
const shareId = 'shr_0000000000000000000000';
const databaseUrl = process.env.SHELF_TEST_LIVE_SLIDES_DATABASE;
if (!databaseUrl || !new URL(databaseUrl).pathname.startsWith('/shelf_u10_')) {
  throw new Error('Use a disposable shelf_u10_ database.');
}

const database = createPostgresDatabase({ connectionString: databaseUrl });
const repos = createPostgresLiveRepositories(database);
const app = Fastify();

function state(text) {
  const ydoc = new Doc();
  const paragraph = new XmlElement('paragraph');

  const body = new XmlText();
  body.insert(0, text);
  paragraph.insert(0, [body]);
  const slide = new XmlElement('slide');
  slide.setAttribute('slideId', 'summary');
  slide.setAttribute('layout', 'title-and-body');
  slide.insert(0, [paragraph]);
  ydoc.getXmlFragment(liveSlidesField).insert(0, [slide]);
  const bytes = encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return bytes;
}

await migratePostgresToLatest(database);
await database
  .insertInto('shelf_artifacts')
  .values({
    artifact_id: artifactId,
    name: 'Live slides browser fixture',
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
    liveType: 'slides',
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
const engines = createLiveEngineRegistry();
const engine = createYjsEngine({
  repositories: repos,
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
  name: 'Live slides browser fixture',
  kind: 'live',
  liveType: 'slides',
}));
async function restore(request) {
  const settings = await repos.getSettings(artifactId);
  const epoch = await repos.bumpEpoch({
    artifactId,
    epoch: settings.epoch,
    state: state(request.body?.text ?? 'Original summary'),
  });
  engine.epochChanged({ artifactId, epoch });
  return { epoch };
}
app.route({ method: 'POST', url: '/test/restore', handler: restore });
const slides = createSlidesAdapter({
  repositories: repos,
  runAgentSession: engine.runAgentSession,
  origin,
  loopbackUrl: () => `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
});

app.route({
  url: '/test/content',
  method: 'GET',
  async handler(request) {
    return slides.read(await repos.getSettings(artifactId), request.query.format ?? 'json');
  },
});

app.route({
  url: '/test/edit',
  method: 'POST',
  async handler(request) {
    return slides.edit(
      {
        settings: await repos.getSettings(artifactId),
        actorId: 'Release bot',
        signal: new AbortController().signal,
        actorName: async () => 'Release bot',
        async mintTicket() {
          const reply = await app.inject({
            method: 'POST',
            url: '/api/v1/live/tickets',
            headers: { 'x-fixture-actor': 'Release bot' },
            payload: { artifactId, engine: 'yjs', permission: 'edit' },
          });
          return reply.json().ticket;
        },
      },
      request.body,
    );
  },
});

const webRoot = join(import.meta.dirname, '../../../../../web/dist');
await registerWebApp(app, { root: webRoot });
app.get('/test/share/:selector', async (request, reply) => {
  if (request.params.selector !== selector) return reply.code(404).send();
  return reply.sendFile('src/live/editors/slides/testing/visitor.html', webRoot);
});
await app.listen({ host: '127.0.0.1', port: 43890 });
