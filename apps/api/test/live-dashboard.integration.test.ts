import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { it } from 'vitest';

import { createShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';

const cwd = resolve(import.meta.dirname, '../../..');
const exec = promisify(execFile);
const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;

async function availablePort() {
  const listener = createServer();
  const port = await new Promise<number>((ready, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected a TCP port.'));
      } else {
        ready(address.port);
      }
    });
  });
  await new Promise<void>((done) => {
    listener.close(() => done());
  });
  return port;
}

it.skipIf(adminUrl === undefined || process.env.SHELF_LIVE_DASHBOARD_BROWSER !== '1')(
  'manages a live artifact through the real dashboard in Chromium and WebKit',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'shelf-live-dashboard-'));
    const database = `shelf_u12_${randomBytes(8).toString('hex')}`;
    const url = new URL(adminUrl as string);
    const admin = new Pool({ connectionString: url.href });
    url.pathname = `/${database}`;
    const port = await availablePort();
    const origin = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      DATABASE_URL: url.href,
      SHELF_STORAGE_DRIVER: 'local',
      SHELF_STORAGE_LOCAL_ROOT: join(directory, 'content'),
      SHELF_INSTALLATION_ID: 'installation-main',
      SHELF_AUTH_BASE_URL: origin,
      SHELF_AUTH_SECRET: 'dashboard-auth-secret-at-least-32-characters',
      SHELF_SHARE_SIGNING_KEY: 'dashboard-share-key-at-least-32-characters',
      SHELF_PRIVACY_KEY: 'dashboard-privacy-key-at-least-32-characters',
      SHELF_WEB_ROOT: join(cwd, 'apps/web/dist'),
      SHELF_TLDRAW_LICENSE_KEY: '',
      SHELF_LIVE_SHEETS: 'false',
      SHELF_LIVE_DASHBOARD_ORIGIN: origin,
    };
    const runAdmin = (args: string[]) =>
      exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], { cwd, env });
    let server: Awaited<ReturnType<typeof createShelfServer>> | undefined;
    try {
      await admin.query(`create database ${database}`);
      await runAdmin(['migrate']);
      const password = join(directory, 'owner-password');
      await writeFile(password, 'dashboard-test-password', { mode: 0o600 });
      await runAdmin([
        'owner',
        'bootstrap',
        '--email',
        'owner@example.test',
        '--name',
        'Owner',
        '--password-file',
        password,
        '--grant',
        'workspace-main:file.publish',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
      ]);
      server = await createShelfServer(
        { ...(await loadShelfServerConfig(env)), port },
        {
          grouping: { idleMs: 1_500 },
        },
      );
      await server.start();
      const playwright = spawn(
        'pnpm',
        ['exec', 'playwright', 'test', '--config', 'src/dashboard/testing/playwright.config.ts'],
        { cwd: join(cwd, 'apps/web'), env, stdio: 'inherit', timeout: 200_000 },
      );
      const [code] = await once(playwright, 'exit');
      if (code !== 0) throw new Error(`Playwright exited with code ${String(code)}.`);
    } finally {
      await server?.close();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  220_000,
);
