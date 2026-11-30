import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, webkit } from '@playwright/test';
import { Pool } from 'pg';
import { it } from 'vitest';

import type { createShelfServer } from '../src/server.js';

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

const skipReason = !adminUrl
  ? 'set SHELF_TEST_POSTGRES_URL to run'
  : [chromium, webkit].every((engine) => existsSync(engine.executablePath()))
    ? undefined
    : 'install Chromium and WebKit to run';

const suites = {
  dashboard: {
    config: 'src/dashboard/testing/playwright.config.ts',
    password: 'dashboard-test-password',
  },
  data: {
    config: 'src/live/editors/data/testing/playwright.config.ts',
    password: 'data-browser-fixture-password',
  },
  'slides charts': {
    config: 'src/live/editors/slides/testing/playwright-charts.config.ts',
    password: 'slides-browser-fixture-password',
  },
} as const;

it.skipIf(Boolean(skipReason)).each(Object.keys(suites) as (keyof typeof suites)[])(
  `%s browser proof in Chromium and WebKit${skipReason ? ` (skipped: ${skipReason})` : ''}`,
  async (suite) => {
    const fixture = suites[suite];
    const { createShelfServer: createBuiltServer } = await import('../dist/server.js');
    const { loadShelfServerConfig } = await import('../dist/server-config.js');
    const directory = await mkdtemp(join(tmpdir(), 'shelf-live-dashboard-'));
    const database = `shelf_u12_${randomBytes(8).toString('hex')}`;
    const url = new URL(adminUrl as string);
    const admin = new Pool({ connectionString: url.href });
    url.pathname = `/${database}`;
    const port = suite === 'slides charts' ? 43891 : await availablePort();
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
      SHELF_TEST_DATA_ORIGIN: origin,
      SHELF_DATA_DIR: join(directory, 'cli-data'),
      SHELF_CONFIG_DIR: join(directory, 'cli'),
    };
    const runAdmin = (args: string[]) =>
      exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], { cwd, env });
    let server: Awaited<ReturnType<typeof createShelfServer>> | undefined;
    try {
      await admin.query(`create database ${database}`);
      await runAdmin(['migrate']);
      const password = join(directory, 'owner-password');
      await writeFile(password, fixture.password, { mode: 0o600 });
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
        'workspace-main:revision.read',
        ...(suite === 'dashboard'
          ? [
              '--grant',
              'private:file.publish',
              '--grant',
              'private:revision.read',
              '--grant',
              'scaleup:file.publish',
              '--grant',
              'scaleup:revision.read',
            ]
          : []),
      ]);
      server = await createBuiltServer(
        { ...(await loadShelfServerConfig(env)), port },
        {
          // The data fixture pins the revision returned by its explicit checkpoint.
          grouping: { idleMs: suite === 'data' ? 120_000 : 1_500 },
        },
      );
      await server.start();
      const browserEnv: NodeJS.ProcessEnv = { ...env };
      if (suite !== 'dashboard') {
        const { stdout } = await runAdmin([
          'credential',
          'issue',
          '--name',
          `${suite} browser fixture`,
          '--grant',
          'workspace-main:live.edit',
          '--grant',
          'workspace-main:revision.read',
          '--grant',
          'workspace-main:file.publish',
        ]);
        browserEnv.SHELF_TOKEN = JSON.parse(stdout).token;
        await exec(
          process.execPath,
          [
            'apps/cli/dist/index.js',
            'profiles',
            'set',
            'default',
            '--url',
            origin,
            '--workspace',
            'workspace-main',
            '--credential-env',
            'SHELF_TOKEN',
            '--allow-insecure-loopback',
          ],
          { cwd, env: browserEnv },
        );
      }
      const playwright = spawn('pnpm', ['exec', 'playwright', 'test', '--config', fixture.config], {
        cwd: join(cwd, 'apps/web'),
        env: browserEnv,
        stdio: 'inherit',
        timeout: 200_000,
      });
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
