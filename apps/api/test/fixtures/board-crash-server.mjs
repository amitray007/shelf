import { createLiveGroupingService, createLiveSealer } from '@shelf/core';
import { createPostgresDatabase, createPostgresLiveRepositories } from '@shelf/postgres';

import { TemporaryContentStore } from '../../dist/adapters/temporary-content-store.js';
import { createShelfApp } from '../../dist/app.js';
import { createLiveEngineRegistry } from '../../dist/live/engines.js';
import { boardSnapshotSource, createBoardEngine } from '../../dist/live/engines/tldraw/index.js';

const [root, port] = process.argv.slice(2);
const connectionString = process.env.SHELF_BOARD_TEST_DATABASE_URL;
const origin = `http://127.0.0.1:${port}`;
const db = createPostgresDatabase({ connectionString });
const repositories = createPostgresLiveRepositories(db);
const store = new TemporaryContentStore(root);
const now = () => new Date();
const onError = (error) => process.send?.({ error: String(error) });
const grouping = createLiveGroupingService({
  repositories,
  sealer: createLiveSealer({
    contentStore: store,
    contentReader: store,
    source: boardSnapshotSource,
  }),
  now,
  onError,
  schedule(delay, run) {
    const timer = setTimeout(() => void run(), delay).unref();
    return () => clearTimeout(timer);
  },
});
const board = createBoardEngine({ repositories, grouping, now, onError }, 'server-test-only');
const app = await createShelfApp({
  dashboardAccess: {},
  contentStore: store,
  contentReader: store,
  authenticator: {
    async authenticate() {},
    async authenticateLive() {
      return {
        kind: 'human-session',
        id: 'owner',
        actorId: 'owner',
        installationId: 'installation',
        async isActive() {
          return true;
        },
      };
    },
  },
  authorizer: { async authorize() {} },
  live: {
    origin,
    board,
    engines: createLiveEngineRegistry(),
    artifacts: {
      async findActiveLiveArtifact(artifactId) {
        const settings = await repositories.getSettings(artifactId);
        if (settings === undefined) return undefined;
        return {
          installationId: 'installation',
          workspaceId: 'workspace',
          engine: 'tldraw',
          ...settings,
        };
      },
      async mayEdit() {
        return true;
      },
    },
  },
});
await app.listen({ host: '127.0.0.1', port: Number(port) });
process.send?.({ origin });
