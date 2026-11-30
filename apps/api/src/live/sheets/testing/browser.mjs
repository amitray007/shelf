import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import {
  createPostgresDatabase,
  createPostgresLiveArtifacts,
  createPostgresLiveInitialSeal,
  createPostgresLiveRepositories,
  migratePostgresToLatest,
} from '@shelf/postgres';
import { TemporaryContentStore } from '../../../../dist/adapters/temporary-content-store.js';
import {
  createSheetSnapshotSource,
  emptySheetState,
  readSheetBindings,
} from '../../../../dist/live/sheets/content.js';
import { registerLiveArtifactRoutes } from '../../../../dist/live/artifacts.js';
import { createLiveContentRegistry } from '../../../../dist/live/content/registry.js';
import { createSheetAdapter } from '../../../../dist/live/sheets/adapter.js';
import { createLiveEngineRegistry } from '../../../../dist/live/engines.js';
import { createYjsEngine } from '../../../../dist/live/engines/yjs/index.js';
import { registerLiveRoutes } from '../../../../dist/live/routes.js';
import { registerErrorHandler } from '../../../../dist/plugins/errors.js';
import { registerWebApp } from '../../../../dist/web-app.js';

const origin = 'http://127.0.0.1:43891';
const artifactId = 'art_0000000000000000000000';
const workspaceId = 'workspace';
const installationId = 'installation';
const selector = 'SHEETVISIT01';
const shareId = 'shr_0000000000000000000000';
const databaseUrl = process.env.SHELF_TEST_LIVE_SHEETS_DATABASE;
if (!databaseUrl || !new URL(databaseUrl).pathname.startsWith('/shelf_u11_')) {
  throw new Error('Use a disposable shelf_u11_ database.');
}

const database = createPostgresDatabase({ connectionString: databaseUrl });
const repos = createPostgresLiveRepositories(database);
const app = Fastify();

const storage = new TemporaryContentStore(await mkdtemp(join(tmpdir(), 'shelf-sheet-fixture-')));
const initialSeal = createPostgresLiveInitialSeal({
  source: createSheetSnapshotSource(),
  contentStore: storage,
  contentReader: storage,
});
const artifacts = createPostgresLiveArtifacts(database, initialSeal, emptySheetState);

await migratePostgresToLatest(database);
await database
  .insertInto('shelf_actors')
  .values({
    actor_id: 'Release bot',
    installation_id: installationId,
    actor_kind: 'service',
    actor_name: 'Release bot',
    auth_user_id: null,
    created_by_actor_id: null,
    created_at: new Date(),
    disabled_at: null,
  })
  .onConflict((conflict) => conflict.doNothing())
  .execute();
await database
  .insertInto('shelf_workspaces')
  .values({
    installation_id: installationId,
    workspace_id: workspaceId,
    created_by_actor_id: 'Release bot',
    created_at: new Date(),
    deleted_at: null,
    deleted_by_actor_id: null,
  })
  .onConflict((conflict) => conflict.doNothing())
  .execute();
await database
  .insertInto('shelf_artifacts')
  .values({
    artifact_id: artifactId,
    name: 'Live sheets browser fixture',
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
    liveType: 'sheet',
    engineVersion: '1',
    state: emptySheetState(),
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
const dependencies = {
  authenticator: {
    async authenticateLive(request) {
      const actorId =
        request.headers['x-fixture-actor'] ??
        (request.headers.authorization === 'Bearer sheet-test-token' ? 'Release bot' : undefined);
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
    async authenticate(request) {
      const authority = await this.authenticateLive(request);
      if (!authority) return undefined;
      return {
        actorId: authority.actorId,
        installationId,
        authenticationMethod: authority.kind,
      };
    },
  },
  contentStore: storage,
  contentReader: storage,
  authorizer: { authorize: async () => undefined },
  revisionRepository: {
    findArtifactIdentity: async (id) =>
      (await repos.getSettings(id)) ? { artifactId: id, installationId, workspaceId } : undefined,
  },
  shareRepository: {
    async findShareByPublicCode(code) {
      return code === selector ? share : undefined;
    },
  },
};
const liveRoutes = await registerLiveRoutes(app, dependencies, {
  engines,
  origin,
  sheetBindings: (id, epoch) =>
    readSheetBindings({ repositories: repos, contentReader: storage }, id, epoch),
  artifacts: {
    async findActiveLiveArtifact(id) {
      if (id !== artifactId) return undefined;
      const settings = await repos.getSettings(id);
      return settings && { ...settings, artifactId, installationId, workspaceId, engine: 'yjs' };
    },
    mayEdit: async () => true,
  },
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
  name: 'Live sheets browser fixture',
  kind: 'live',
  liveType: 'sheet',
}));
async function restore() {
  const settings = await repos.getSettings(artifactId);
  const epoch = await repos.bumpEpoch({
    artifactId,
    epoch: settings.epoch,
    state: emptySheetState(),
  });
  engine.epochChanged({ artifactId, epoch });
  return { epoch };
}
app.route({ method: 'POST', url: '/test/restore', handler: restore });
const content = createLiveContentRegistry();
content.register(
  'sheet',
  createSheetAdapter({
    contentReader: storage,
    repositories: repos,
    runAgentSession: engine.runAgentSession,
    origin,
    loopbackUrl: () => `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
  }),
);
registerLiveArtifactRoutes(
  app,
  dependencies,
  {
    persistence: artifacts,
    sheetsEnabled: true,
    onSlotChanged: engine.slotChanged,
    content,
  },
  false,
  liveRoutes.mint,
);

const webRoot = join(import.meta.dirname, '../../../../../web/dist');
await registerWebApp(app, { root: webRoot, origin, sheetEditorWasm: true });
app.get('/test/share/:selector', async (request, reply) => {
  if (request.params.selector !== selector) return reply.code(404).send();
  void reply.header(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' ws://127.0.0.1:43891",
  );
  return reply.sendFile('src/live/editors/sheet/testing/visitor.html', webRoot);
});
await app.listen({ host: '127.0.0.1', port: 43891 });
