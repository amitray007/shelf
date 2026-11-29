import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { createShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';

const cwd = resolve(import.meta.dirname, '../../..');
const exec = promisify(execFile);
const postgres = process.env.SHELF_TEST_POSTGRES_URL;
const browserEnabled = process.env.SHELF_LIVE_BROWSER === '1';
const ownerPassword = 'sealed-views-fixture-password';

async function availablePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address.');
  await new Promise<void>((done) => {
    socket.close(() => done());
  });
  return address.port;
}

async function withShelf(prove: (origin: string, token: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'shelf-sealed-views-'));
  const database = `shelf_fx9_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: postgres });
  const databaseUrl = new URL(postgres as string);
  databaseUrl.pathname = `/${database}`;
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl.href,
    SHELF_LIVE_AGENT_PACING: 'off',
    SHELF_STORAGE_DRIVER: 'local',
    SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
    SHELF_INSTALLATION_ID: 'installation-main',
    SHELF_AUTH_BASE_URL: origin,
    SHELF_LIVE_DASHBOARD_ORIGIN: origin,
    SHELF_AUTH_SECRET: 'sealed-views-auth-secret-at-least-32-characters',
    SHELF_SHARE_SIGNING_KEY: 'sealed-views-signing-secret-at-least-32-characters',
    SHELF_PRIVACY_KEY: 'sealed-views-privacy-secret-at-least-32-characters',
    SHELF_WEB_ROOT: join(cwd, 'apps/web/dist'),
    SHELF_LIVE_SHEETS: 'true',
    SHELF_TLDRAW_LICENSE_KEY: 'server-test-only',
  };
  const operator = (args: string[]) =>
    exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], { cwd, env });
  let server: Awaited<ReturnType<typeof createShelfServer>> | undefined;
  try {
    await admin.query(`create database ${database}`);
    await operator(['migrate']);
    const password = join(root, 'owner-password');
    await writeFile(password, ownerPassword, { mode: 0o600 });
    const grants = [
      '--grant',
      'workspace-main:file.publish',
      '--grant',
      'workspace-main:live.edit',
      '--grant',
      'workspace-main:revision.read',
    ];
    await operator([
      'owner',
      'bootstrap',
      '--email',
      'owner@example.test',
      '--name',
      'Owner',
      '--password-file',
      password,
      ...grants,
    ]);
    const { stdout } = await operator(['credential', 'issue', '--name', 'Fixture', ...grants]);
    const { token } = JSON.parse(stdout) as { token: string };
    server = await createShelfServer(
      { ...(await loadShelfServerConfig(env)), port },
      { grouping: { idleMs: 120_000 } },
    );
    await server.start();
    await prove(origin, token);
  } finally {
    await server?.close();
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  }
}

it.skipIf(postgres === undefined)(
  'exports current chart rows to DOCX and keeps sealed rows after slot history evicts them',
  async () => {
    await withShelf(async (origin, token) => {
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      async function send(path: string, data: unknown) {
        const response = await fetch(`${origin}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(data),
        });
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      }
      const { artifactId } = await send('/api/v1/live/artifacts', {
        liveType: 'doc',
        workspaceId: 'workspace-main',
        title: 'Doc chart sealing',
        description: 'Document chart with one retained slot version',
        slots: [
          {
            slotName: 'counts',
            mode: 'replace',
            retainVersions: 1,
            schema: { type: 'object', properties: { total: { type: 'integer' } } },
          },
        ],
      });
      const live = `/api/v1/live/artifacts/${artifactId}`;
      const push = (total: number) =>
        send(`${live}/slots/counts/versions`, {
          idempotencyKey: randomUUID(),
          rows: [{ total }],
        });
      await push(34);
      await send(`${live}/edits`, {
        liveType: 'doc',
        idempotencyKey: randomUUID(),
        operations: [
          {
            op: 'insertBlock',
            blockId: 'chart',
            afterBlockId: null,
            block: {
              type: 'chart',
              attrs: {
                slot: 'counts',
                spec: {
                  title: 'Current counts',
                  mark: 'bar',
                  encoding: { y: { field: 'total', type: 'quantitative' } },
                },
              },
            },
          },
        ],
      });
      const checkpoint = await fetch(`${origin}${live}/checkpoint`, {
        method: 'POST',
        headers: { authorization: headers.authorization },
      });
      expect(checkpoint.ok, await checkpoint.clone().text()).toBe(true);
      const current = await fetch(`${origin}/api/v1/artifacts/${artifactId}`, { headers });
      expect(current.ok).toBe(true);
      const {
        latestRevision: { revisionId },
      } = await current.json();
      await push(88);
      const evicted = await fetch(`${origin}${live}/slots/counts?version=1`, { headers });
      expect(evicted.status).toBe(400);
      const working = await fetch(`${origin}${live}/slots/counts`, { headers });
      expect(working.ok).toBe(true);
      expect(await working.json()).toMatchObject({ version: 2, rows: [{ total: 88 }] });
      const exportDir = await mkdtemp(join(tmpdir(), 'shelf-chart-docx-'));
      try {
        const output = join(exportDir, 'chart.docx');
        await exec(
          process.execPath,
          [
            'apps/cli/dist/index.js',
            'live',
            'export',
            '--artifact',
            artifactId,
            '--format',
            'docx',
            '--output',
            output,
            '--url',
            origin,
            '--allow-insecure-loopback',
          ],
          { cwd, env: { ...process.env, SHELF_TOKEN: token } },
        );
        const { stdout } = await exec('unzip', ['-p', output, 'word/document.xml']);
        expect(stdout).toMatch(
          /<w:t[^>]*>Current counts<\/w:t>.*<w:tbl>.*>total<.*>88<.*<\/w:tbl>/su,
        );
        expect(stdout).not.toContain('>34<');
      } finally {
        await rm(exportDir, { recursive: true, force: true });
      }
      async function entry(path: string) {
        const query = new URLSearchParams({ path });
        const response = await fetch(
          `${origin}/api/v1/revisions/${revisionId}/tree/content?${query}`,
          { headers },
        );
        expect(response.ok, await response.clone().text()).toBe(true);
        return response.json();
      }
      const index = await entry('slots.json');
      expect(index).toEqual([expect.objectContaining({ slotName: 'counts', version: 1 })]);
      expect(await entry(index[0].path)).toEqual([{ total: 34 }]);
    });
  },
  60_000,
);

it.skipIf(postgres === undefined || !browserEnabled)(
  'renders sealed live revisions in Chromium and WebKit',
  async () => {
    await withShelf(async (origin, token) => {
      const playwright = spawn(
        'pnpm',
        ['exec', 'playwright', 'test', '--config', 'src/live/testing/sealed-views.config.ts'],
        {
          cwd: join(cwd, 'apps/web'),
          env: {
            ...process.env,
            SHELF_SEALED_VIEWS_ORIGIN: origin,
            SHELF_TOKEN: token,
            SHELF_TEST_OWNER_PASSWORD: ownerPassword,
          },
          stdio: 'inherit',
          timeout: 180_000,
        },
      );
      const [code] = await once(playwright, 'exit');
      expect(code).toBe(0);
    });
  },
  210_000,
);
