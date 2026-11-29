import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ArtifactRevisionPage } from '@shelf/contracts';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { createShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const cwd = resolve(import.meta.dirname, '../../..');
const exec = promisify(execFile);

async function availablePort() {
  const listener = createServer();
  const port = await new Promise<number>((ready, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      if (address === null || typeof address === 'string')
        reject(new Error('Expected a TCP port.'));
      else ready(address.port);
    });
  });
  await new Promise<void>((done) => {
    listener.close(() => done());
  });
  return port;
}

it.skipIf(adminUrl === undefined)(
  'serves committed document operations through HTTP, CLI and MCP',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-doc-surface-'));
    const database = `shelf_doc_${randomBytes(8).toString('hex')}`;
    const admin = new Pool({ connectionString: adminUrl });
    const url = new URL(adminUrl as string);
    url.pathname = `/${database}`;
    const port = await availablePort();
    const origin = `http://127.0.0.1:${port}`;
    const browser = process.env.SHELF_LIVE_BROWSER === '1';
    const env = {
      ...process.env,
      DATABASE_URL: url.href,
      SHELF_STORAGE_DRIVER: 'local',
      SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
      SHELF_INSTALLATION_ID: 'installation-main',
      SHELF_AUTH_BASE_URL: origin,
      SHELF_AUTH_SECRET: 'doc-surface-auth-secret-at-least-32-characters',
      SHELF_SHARE_SIGNING_KEY: 'doc-surface-share-key-at-least-32-characters',
      SHELF_TLDRAW_LICENSE_KEY: 'server-test-only',
      SHELF_PRIVACY_KEY: 'doc-surface-privacy-key-at-least-32-characters',
      ...(browser ? { SHELF_WEB_ROOT: join(cwd, 'apps/web/dist') } : {}),
    };
    const runAdmin = async (args: string[]) => {
      const { stdout } = await exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], {
        cwd,
        env,
      });
      return JSON.parse(stdout) as { token: string };
    };
    const server = await createShelfServer(
      { ...(await loadShelfServerConfig(env)), port },
      {
        grouping: { idleMs: 15_000 },
      },
    );
    try {
      await admin.query(`create database ${database}`);
      await runAdmin(['migrate']);
      const password = join(root, 'owner-password');
      await writeFile(password, 'doc-surface-owner-password', { mode: 0o600 });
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
      const { token } = await runAdmin([
        'credential',
        'issue',
        '--name',
        'Editor',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
        '--grant',
        'workspace-main:file.publish',
      ]);
      const reader = await runAdmin([
        'credential',
        'issue',
        '--name',
        'Reader',
        '--grant',
        'workspace-main:revision.read',
      ]);
      await server.start();

      const cliEnv = {
        ...env,
        SHELF_CONFIG_DIR: join(root, 'profile'),
        SHELF_DATA_DIR: join(root, 'data'),
        SHELF_TOKEN: token,
      };
      const cli = async (...args: string[]) => {
        const { stdout } = await exec(process.execPath, ['apps/cli/dist/index.js', ...args], {
          cwd,
          env: cliEnv,
        });
        return JSON.parse(stdout) as Record<string, unknown>;
      };
      await cli(
        'profiles',
        'set',
        'default',
        '--url',
        origin,
        '--allow-insecure-loopback',
        '--workspace',
        'workspace-main',
        '--credential-env',
        'SHELF_TOKEN',
      );
      const board = await cli(
        'live',
        'create',
        '--type',
        'board',
        '--title',
        'Board content',
        '--description',
        'Test board',
      );
      const boardContent = await fetch(
        `${origin}/api/v1/live/artifacts/${String(board.artifactId)}/content?format=json`,
        { headers: { Authorization: `Bearer ${reader.token}` } },
      );
      expect(boardContent.status).toBe(200);
      await expect(boardContent.json()).resolves.toMatchObject({
        format: 'json',
        content: expect.arrayContaining([expect.objectContaining({ typeName: 'page' })]),
      });
      const { artifactId } = await cli(
        'live',
        'create',
        '--type',
        'doc',
        '--title',
        'Surface',
        '--description',
        'Test doc',
      );
      const path = `${origin}/api/v1/live/artifacts/${String(artifactId)}`;
      const operations = [
        {
          op: 'insertBlock',
          blockId: 'summary',
          afterBlockId: null,
          block: { type: 'paragraph', content: [{ type: 'text', text: 'First draft' }] },
        },
      ];
      const body = { liveType: 'doc', operations, idempotencyKey: 'first-draft' };
      const edit = (input: unknown, credential?: string) =>
        fetch(`${path}/edits`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
          },
          body: JSON.stringify(input),
        });
      expect((await edit(body)).status).toBe(401);
      expect((await edit(body, reader.token)).status).toBe(403);
      expect((await edit({ ...body, operations: [{ op: 'insertBlock' }] }, token)).status).toBe(
        400,
      );
      expect((await edit({ ...body, idempotencyKey: undefined }, token)).status).toBe(400);
      expect(
        (
          await edit(
            {
              ...body,
              operations: [{ ...operations[0], block: { type: 'invalid' } }],
            },
            token,
          )
        ).status,
      ).toBe(400);

      const ops = join(root, 'ops.json');
      await writeFile(ops, JSON.stringify(operations));
      const committed = await cli(
        'live',
        'edit',
        '--artifact',
        String(artifactId),
        '--ops',
        ops,
        '--idempotency-key',
        body.idempotencyKey,
      );
      expect(committed).toMatchObject({ committedSequence: 1, committedProgress: 1 });
      const replay = await edit(body, token);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(committed);
      const changed = await edit({ ...body, status: 'Different request' }, token);
      expect(await changed.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });

      const read = await cli('live', 'read', '--artifact', String(artifactId), '--format', 'json');
      expect(read.content).toMatchObject({
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { id: 'summary' }, content: [{ text: 'First draft' }] },
        ],
      });
      const markdown = join(root, 'doc.md');
      const docx = join(root, 'doc.docx');
      await cli(
        'live',
        'export',
        '--artifact',
        String(artifactId),
        '--format',
        'markdown',
        '--output',
        markdown,
      );
      await cli(
        'live',
        'export',
        '--artifact',
        String(artifactId),
        '--format',
        'docx',
        '--output',
        docx,
      );
      expect(await readFile(markdown, 'utf8')).toBe('First draft');
      const { stdout } = await exec('unzip', ['-p', docx, 'word/document.xml']);
      expect(stdout).toContain('First draft');

      const checkpoint = await cli('live', 'checkpoint', '--artifact', String(artifactId));
      const history = (await cli(
        'artifacts',
        'history',
        '--artifact',
        String(artifactId),
        '--limit',
        '1',
      )) as unknown as ArtifactRevisionPage;
      const revisionId = history.items[0]?.revisionId;
      expect(revisionId).toMatch(/^rev_/u);
      // The agent's disconnect can seal the edit before the explicit checkpoint.
      expect([null, revisionId]).toContain(checkpoint.revisionId);
      const sealed = join(root, 'sealed.json');
      await cli(
        'folders',
        'download',
        '--revision',
        String(revisionId),
        '--path',
        'content.json',
        '--output',
        sealed,
      );
      expect(JSON.parse(await readFile(sealed, 'utf8'))).toEqual(read.content);
      await exec(process.execPath, ['apps/cli/test/live-mcp-roundtrip.mjs'], { cwd, env: cliEnv });

      if (browser) {
        const share = async (access: 'public' | 'protected', key: string, revision?: string) => {
          const result = await cli(
            'shares',
            'create',
            '--artifact',
            String(artifactId),
            '--access',
            access,
            '--idempotency-key',
            key,
            ...(revision === undefined ? [] : ['--revision', revision]),
          );
          return new URL(String(result.url), origin).href;
        };
        const latest = await share('public', 'latest');
        const protectedLatest = await share('protected', 'protected-latest');
        const pinned = await share('public', 'pinned', String(revisionId));
        await exec(
          'pnpm',
          [
            '--filter',
            '@shelf/web',
            'exec',
            'playwright',
            'test',
            '--config',
            'src/live/testing/production-share.config.ts',
          ],
          {
            cwd,
            env: {
              ...env,
              SHELF_LIVE_BROWSER_FIXTURE: JSON.stringify({
                origin,
                artifactId,
                token,
                latest,
                protectedLatest,
                pinned,
              }),
            },
          },
        );
      }
    } finally {
      await server.close();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  65_000,
);
