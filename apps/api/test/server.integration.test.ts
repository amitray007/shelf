import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createShelfPersistence } from '../src/persistence.js';
import { createShelfServer } from '../src/server.js';
import { DEFAULT_MAX_FILE_BYTES, type ShelfServerConfig } from '../src/server-config.js';

const adminConnectionString = process.env.SHELF_TEST_POSTGRES_URL;
const describePostgres = adminConnectionString === undefined ? describe.skip : describe;
let databaseName = '';
let contentRoot = '';
let config: ShelfServerConfig;

beforeEach(async () => {
  if (adminConnectionString === undefined) return;
  databaseName = `shelf_server_test_${randomBytes(8).toString('hex')}`;
  contentRoot = await mkdtemp(join(tmpdir(), 'shelf-server-integration-'));
  const connectionUrl = new URL(adminConnectionString);
  connectionUrl.pathname = `/${databaseName}`;
  config = {
    host: '127.0.0.1',
    port: 0,
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    installationId: 'installation-main',
    auth: {
      baseUrl: 'http://127.0.0.1:3000',
      secret: 'server-integration-secret-at-least-32-characters',
    },
    share: { signingKey: 'server-share-signing-key-at-least-32-characters' },
    persistence: {
      postgres: { connectionString: connectionUrl.toString() },
      content: { driver: 'local', root: contentRoot },
    },
  };
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }
});

afterEach(async () => {
  if (adminConnectionString === undefined) return;
  await rm(contentRoot, { force: true, recursive: true });
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

describePostgres('production server assembly', () => {
  it('refuses to start when migrations are missing', async () => {
    const server = await createShelfServer(config);
    try {
      await expect(server.start()).rejects.toThrow('migrations');
    } finally {
      await server.close();
    }
  });

  it('serves health and closes idempotently after explicit migration', async () => {
    const migration = createShelfPersistence(config.persistence);
    try {
      await migration.migrate();
    } finally {
      await migration.close();
    }
    const server = await createShelfServer(config);
    try {
      const address = await server.start();
      await expect(
        fetch(`${address}/health/live`).then((response) => response.json()),
      ).resolves.toEqual({
        status: 'ok',
      });
      await expect(
        fetch(`${address}/health/ready`).then((response) => response.json()),
      ).resolves.toEqual({
        status: 'ready',
      });
    } finally {
      await Promise.all([server.close(), server.close()]);
    }
  });
});
