import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ArtifactRevisionPage } from '@shelf/contracts';
import { createPostgresDatabase, createPostgresLiveRepositories } from '@shelf/postgres';
import { Client, Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';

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

async function seedOversizedDocument(connectionString: string, artifactId: string) {
  const db = createPostgresDatabase({ connectionString });
  const document = new Y.Doc();
  try {
    const fragment = document.getXmlFragment('default');
    for (const [blockId, depth] of [
      ['deepest', 78],
      ['second', 70],
    ] as const) {
      let parent = new Y.XmlElement('blockquote');
      parent.setAttribute('id', blockId);
      fragment.push([parent]);
      for (let level = 0; level < depth; level++) {
        const child = new Y.XmlElement(level === depth - 1 ? 'paragraph' : 'blockquote');
        parent.push([child]);
        parent = child;
      }
    }
    await createPostgresLiveRepositories(db).transaction(artifactId, async (transaction) => {
      const key = { artifactId, epoch: 1 };
      const groupId = randomBytes(8).toString('hex');
      const actorId = 'legacy-editor';
      const at = new Date();
      const sequence = await transaction.append({
        ...key,
        actorId,
        update: Y.encodeStateAsUpdate(document),
      });
      await transaction.openGroup({ ...key, groupId, openedAt: at });
      await transaction.recordStep({
        ...key,
        groupId,
        stepId: randomBytes(8).toString('hex'),
        actorId,
        startedAt: at,
        endedAt: at,
        firstSequence: sequence,
      });
      await transaction.extendGroup({ ...key, groupId, lastEditAt: at, throughSequence: sequence });
    });
  } finally {
    document.destroy();
    await db.destroy();
  }
}

async function pauseBeforeDocxSlotRead(
  artifactId: string,
  read: () => Promise<Response>,
  update: () => Promise<void>,
) {
  const query = Client.prototype.query;
  const reached = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  let paused = false;
  const hook = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: Parameters<Client['query']>
  ) {
    const [sql, parameters] = args;
    if (
      !paused &&
      typeof sql === 'string' &&
      Array.isArray(parameters) &&
      parameters[0] === artifactId &&
      sql.includes('order by version desc limit 1')
    ) {
      paused = true;
      reached.resolve(undefined);
      return resume.promise.then(() => Reflect.apply(query, this, args));
    }
    return Reflect.apply(query, this, args);
  });
  const response = read();
  try {
    await Promise.race([
      reached.promise,
      response.then(({ status }) => {
        throw new Error(`DOCX export ended before reading the slot (${status}).`);
      }),
    ]);
    await update();
  } finally {
    resume.resolve(undefined);
    hook.mockRestore();
  }
  return response;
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
      SHELF_LIVE_AGENT_PACING: 'off',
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
      const docxPath = `${path}/export?format=docx`;
      expect((await fetch(docxPath)).status).toBe(401);
      const served = await fetch(docxPath, {
        headers: { Authorization: `Bearer ${reader.token}` },
      });
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toContain(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      expect(served.headers.get('cache-control')).toBe('no-store');
      expect(
        Buffer.from(await served.arrayBuffer())
          .subarray(0, 2)
          .toString(),
      ).toBe('PK');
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
      expect(checkpoint.revisionId).toBe(revisionId);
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

      const slotHeaders = {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      };
      const slotPath = `${path}/slots/report`;
      const declared = await fetch(slotPath, {
        method: 'PUT',
        headers: slotHeaders,
        body: JSON.stringify({
          mode: 'replace',
          schema: { type: 'object', properties: { reading: { type: 'integer' } } },
        }),
      });
      expect(declared.status).toBe(200);
      const push = async (reading: number) => {
        const response = await fetch(`${slotPath}/versions`, {
          method: 'POST',
          headers: slotHeaders,
          body: JSON.stringify({ rows: [{ reading }], idempotencyKey: `version-${reading}` }),
        });
        expect(response.ok, await response.text()).toBe(true);
      };
      await push(234);
      const chart = {
        type: 'chart',
        attrs: {
          slot: 'report',
          spec: { mark: 'bar', encoding: { y: { field: 'reading', type: 'quantitative' } } },
        },
      };
      const inserted = await edit(
        {
          ...body,
          idempotencyKey: 'insert-chart',
          operations: [
            { op: 'insertBlock', blockId: 'chart', afterBlockId: 'summary', block: chart },
          ],
        },
        token,
      );
      expect(inserted.ok, await inserted.text()).toBe(true);
      const snapshot = await pauseBeforeDocxSlotRead(
        String(artifactId),
        () =>
          fetch(docxPath, {
            headers: { Authorization: `Bearer ${reader.token}` },
            signal: AbortSignal.timeout(10_000),
          }),
        async () => {
          await push(789);
          const updatedDraft = await edit(
            {
              ...body,
              idempotencyKey: 'update-draft',
              operations: [
                {
                  op: 'replaceBlock',
                  blockId: 'summary',
                  block: { type: 'paragraph', content: [{ type: 'text', text: 'Later draft' }] },
                },
              ],
            },
            token,
          );
          expect(updatedDraft.ok, await updatedDraft.text()).toBe(true);
        },
      );
      expect(snapshot.status).toBe(200);
      const capturedDocx = join(root, 'snapshot.docx');
      await writeFile(capturedDocx, Buffer.from(await snapshot.arrayBuffer()));
      const { stdout: capturedXml } = await exec('unzip', [
        '-p',
        capturedDocx,
        'word/document.xml',
      ]);
      expect(capturedXml).toContain('First draft');
      expect(capturedXml).toContain('>234<');
      expect(capturedXml).not.toMatch(/Later draft|>789</u);

      const legacy = await cli(
        'live',
        'create',
        '--type',
        'doc',
        '--title',
        'Legacy',
        '--description',
        'Repair fixture',
      );
      const legacyId = String(legacy.artifactId);
      const legacyPath = `${origin}/api/v1/live/artifacts/${legacyId}`;
      await seedOversizedDocument(url.href, legacyId);
      expect(
        (await fetch(`${legacyPath}/content?format=json`, { headers: slotHeaders })).status,
      ).toBe(413);
      const partial = await fetch(`${legacyPath}/edits`, {
        method: 'POST',
        headers: slotHeaders,
        body: JSON.stringify({
          liveType: 'doc',
          idempotencyKey: 'repair-by-id',
          operations: [
            {
              op: 'replaceBlock',
              blockId: 'deepest',
              block: { type: 'paragraph', content: [{ type: 'text', text: 'Recovered text' }] },
            },
          ],
        }),
      });
      const partialBody = await partial.text();
      expect(partial.status, partialBody).toBe(200);
      expect(JSON.parse(partialBody)).toMatchObject({ committedProgress: 1, committedSequence: 2 });
      expect(
        (await fetch(`${legacyPath}/content?format=json`, { headers: slotHeaders })).status,
      ).toBe(413);
      const nonReducing = await fetch(`${legacyPath}/edits`, {
        method: 'POST',
        headers: slotHeaders,
        body: JSON.stringify({
          liveType: 'doc',
          idempotencyKey: 'no-repair',
          operations: [
            {
              op: 'replaceBlock',
              blockId: 'deepest',
              block: { type: 'paragraph', content: [{ type: 'text', text: 'Recovered text' }] },
            },
          ],
        }),
      });
      expect(nonReducing.status, await nonReducing.text()).toBe(413);
      await writeFile(ops, JSON.stringify([{ op: 'deleteBlock', blockId: 'second' }]));
      expect(await cli('live', 'edit', '--artifact', legacyId, '--ops', ops)).toMatchObject({
        committedProgress: 1,
        committedSequence: 3,
      });
      expect(
        await cli('live', 'read', '--artifact', legacyId, '--format', 'markdown'),
      ).toMatchObject({
        content: 'Recovered text',
      });

      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTlsAAAAASUVORK5CYII=';
      const imageFile = join(root, 'photo.png');
      await writeFile(imageFile, Buffer.from(png, 'base64'));
      const { publish } = await cli(
        'publish',
        imageFile,
        '--title',
        'Photo',
        '--description',
        'Export image',
      );
      const imageId = (publish as { revisionId: string }).revisionId;
      const unavailable = 'https://external.example/image.png?query=1';
      const image = {
        type: 'image',
        attrs: { src: `${origin}/api/v1/revisions/${imageId}/preview`, alt: 'Embedded photo' },
      };
      const external = { type: 'image', attrs: { src: unavailable, alt: 'External photo' } };
      const link = (text: string, href: string) => ({
        type: 'text',
        text,
        marks: [{ type: 'link', attrs: { href } }],
      });
      const linked = {
        type: 'paragraph',
        content: [
          link('Web link', 'https://example.org/?one=1&two=2'),
          link('Email link', 'mailto:reader@example.org'),
          // oxlint-disable-next-line eslint/no-script-url -- The export must strip this link.
          link('Plain label', 'javascript:alert(1)'),
        ],
      };
      const combined = await edit(
        {
          liveType: 'doc',
          idempotencyKey: 'export-media',
          operations: [image, external, linked].map((block, index) => ({
            op: 'insertBlock',
            blockId: `media-${index}`,
            afterBlockId: index === 0 ? 'summary' : `media-${index - 1}`,
            block,
          })),
        },
        token,
      );
      expect(combined.ok, await combined.text()).toBe(true);
      const exported = await fetch(docxPath, {
        headers: { authorization: `Bearer ${reader.token}` },
      });
      expect(exported.status).toBe(200);
      await writeFile(docx, Buffer.from(await exported.arrayBuffer()));
      const { stdout: mediaList } = await exec('unzip', ['-Z1', docx]);
      const imageEntry = mediaList
        .trim()
        .split('\n')
        .find((file) => /^word\/media\/.+\.png$/u.test(file));
      expect(imageEntry).toBeDefined();
      const embedded = await exec('unzip', ['-p', docx, imageEntry ?? ''], { encoding: 'buffer' });
      expect(embedded.stdout.toString('base64')).toBe(png);
      const { stdout: documentXml } = await exec('unzip', ['-p', docx, 'word/document.xml']);
      const { stdout: relationships } = await exec('unzip', [
        '-p',
        docx,
        'word/_rels/document.xml.rels',
      ]);
      expect(documentXml).toContain(unavailable);
      expect(documentXml).toContain('Plain label');
      expect(relationships).toContain('https://example.org/?one=1&amp;two=2');
      expect(relationships).toContain('mailto:reader@example.org');
      expect(relationships).not.toMatch(/javascript:/u);

      const deck = await cli(
        'live',
        'create',
        '--type',
        'slides',
        '--title',
        'Deck',
        '--description',
        'Export fixture',
      );
      const deckPath = `${origin}/api/v1/live/artifacts/${String(deck.artifactId)}`;
      const deckEdit = await fetch(`${deckPath}/edits`, {
        method: 'POST',
        headers: slotHeaders,
        body: JSON.stringify({
          liveType: 'slides',
          idempotencyKey: 'deck-media',
          operations: [
            {
              op: 'addSlide',
              slideId: 'media',
              afterSlideId: null,
              slide: {
                layout: 'image',
                content: [image, external, linked],
              },
            },
          ],
        }),
      });
      expect(deckEdit.ok, await deckEdit.text()).toBe(true);
      const deckUrl = `${deckPath}/export?format=html`;
      const response = await fetch(deckUrl, { headers: slotHeaders });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(`<img alt="Embedded photo" src="data:image/png;base64,${png}">`);
      expect(html).toContain(unavailable);
      expect(html).not.toContain(`src="${unavailable}"`);
      expect(html).toContain('href="https://example.org/?one=1&amp;two=2"');
      expect(html).toContain('href="mailto:reader@example.org"');
      expect(html).toContain('Plain label');
      expect(html).not.toContain('href="javascript:');
      expect(
        (await fetch(`${deckUrl}&revisionId=${String(revisionId)}`, { headers: slotHeaders }))
          .status,
      ).toBe(404);
    } finally {
      await server.close();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  65_000,
);
