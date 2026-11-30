import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { createAccessCredentialService } from '@shelf/auth';
import type { DashboardCredentialGrant } from '@shelf/contracts';
import {
  createPostgresDatabase,
  createPostgresLiveRepositories,
  PostgresAuthRepository,
} from '@shelf/postgres';
import { columnName, sheetCellId, sheetModel } from '@shelf/core/live/sheets';
import { LocalContentStorage } from '@shelf/storage';
import { JsonChunkAssembler, TLSyncErrorCloseEventCode } from '@tldraw/sync-core';
import { toRichText } from '@tldraw/tlschema';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import {
  AuthFirstYjsProvider,
  YJS_EPOCH_CHANGED_CLOSE_CODE,
} from '../src/live/engines/yjs/provider.js';
import { boardSchema } from '../src/live/engines/tldraw/snapshot.js';
import { runBackupCommand } from '../src/operator/backup.js';
import { runShelfAdmin } from '../src/operator/cli.js';
import type { createShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const exec = promisify(execFile);
const cwd = resolve(import.meta.dirname, '../../..');

function connect(origin: string, artifactId: string, ticket: string) {
  const document = new Y.Doc();
  const closeCodes: number[] = [];
  const saved: string[] = [];
  const websocket = new HocuspocusProviderWebsocket({
    url: `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
    autoConnect: false,
    maxAttempts: 1,
    WebSocketPolyfill: class extends WebSocket {
      constructor(url: string) {
        super(url, { origin: 'http://127.0.0.1' });
      }
    },
  });
  const provider = new AuthFirstYjsProvider({
    document,
    name: artifactId,
    token: ticket,
    websocketProvider: websocket,
    onStateless: ({ payload }) => saved.push(payload),
    onClose: ({ event }) => {
      closeCodes.push(event.code);
      websocket.disconnect();
    },
  });
  provider.attach();
  void websocket.connect().catch(() => undefined);
  return {
    document,
    provider,
    closeCodes,
    saved,
    dispose() {
      provider.destroy();
      websocket.destroy();
      document.destroy();
    },
  };
}

function addParagraph(document: Y.Doc, value: string) {
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  text.insert(0, value);
  paragraph.insert(0, [text]);
  document.getXmlFragment('default').push([paragraph]);
}

async function fetchStreamingSealedRows(url: string, rows: object[]) {
  const byteCount = Buffer.byteLength(JSON.stringify(rows));
  const pause = Promise.withResolvers<undefined>();
  const read = LocalContentStorage.prototype.read;
  let paused = false;
  const storage = vi
    .spyOn(LocalContentStorage.prototype, 'read')
    .mockImplementation(async function (this: LocalContentStorage, content, options) {
      const bytes = await read.call(this, content, options);
      if (content.byteCount !== byteCount || options.signal === undefined) return bytes;
      return (async function* () {
        for await (const chunk of bytes) {
          paused = true;
          yield chunk;
          await pause.promise;
        }
      })();
    });
  try {
    const response = await fetch(url, {
      headers: { 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(3_000),
    });
    await vi.waitFor(() => expect(paused).toBe(true));
    return response;
  } finally {
    pause.resolve(undefined);
    storage.mockRestore();
  }
}

it.skipIf(adminUrl === undefined)(
  'drives live edits, restore, offline sealing and backup through production wiring',
  async () => {
    const { createShelfServer: createBuiltServer } = await import('../dist/server.js');
    const root = await mkdtemp(join(tmpdir(), 'shelf-live-runtime-'));
    const suffix = randomBytes(8).toString('hex');
    const database = `shelf_live_runtime_${suffix}`;
    const restoredDatabase = `${database}_restored`;
    const admin = new Pool({ connectionString: adminUrl });
    const url = new URL(adminUrl as string);
    url.pathname = `/${database}`;
    const origin = 'http://127.0.0.1';
    const environment = {
      ...process.env,
      DATABASE_URL: url.href,
      SHELF_STORAGE_DRIVER: 'local',
      SHELF_LIVE_SHEETS: 'true',
      SHELF_TLDRAW_LICENSE_KEY: ' server-test-only ',
      SHELF_LIVE_AGENT_PACING: 'off',
      SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
      SHELF_CONFIG_DIR: join(root, 'cli-config'),
      SHELF_DATA_DIR: join(root, 'cli-data'),
      SHELF_INSTALLATION_ID: 'installation-main',
      SHELF_AUTH_BASE_URL: origin,
      SHELF_AUTH_SECRET: 'runtime-live-auth-secret-at-least-32-characters',
      SHELF_SHARE_SIGNING_KEY: 'runtime-live-share-key-at-least-32-characters',
      SHELF_PRIVACY_KEY: 'runtime-live-privacy-key-at-least-32-characters',
    };
    const runAdmin = async (args: string[], env = environment) => {
      const { stdout } = await exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], {
        cwd,
        env,
      });
      return JSON.parse(stdout) as Record<string, unknown>;
    };
    const peers: ReturnType<typeof connect>[] = [];
    const boards: WebSocket[] = [];
    const config = { ...(await loadShelfServerConfig(environment)), port: 0 };
    const databasePool = new Pool({ connectionString: url.href });
    const server = await createBuiltServer(config);
    const restarted: Awaited<ReturnType<typeof createShelfServer>>[] = [];
    try {
      await admin.query(`create database ${database}`);
      await admin.query(`create database ${restoredDatabase}`);
      await runAdmin(['migrate']);
      const passwordFile = join(root, 'owner-password');
      await writeFile(passwordFile, 'runtime-live-owner-password', { mode: 0o600 });
      await runAdmin([
        'owner',
        'bootstrap',
        '--email',
        'owner@example.test',
        '--name',
        'Owner',
        '--password-file',
        passwordFile,
        '--grant',
        'workspace-main:file.publish',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
      ]);
      const credential = await runAdmin([
        'credential',
        'issue',
        '--name',
        'Live Operator',
        '--grant',
        'workspace-main:file.publish',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
      ]);
      const editor = await runAdmin([
        'credential',
        'issue',
        '--name',
        'Edit Only',
        '--grant',
        'workspace-main:live.edit',
      ]);
      let baseUrl = await server.start();
      const cli = async (args: string[], options: { stdin?: string; token?: unknown } = {}) => {
        const processResult = exec(
          process.execPath,
          ['apps/cli/dist/index.js', ...args, '--url', baseUrl, '--allow-insecure-loopback'],
          {
            cwd,
            env: { ...environment, SHELF_TOKEN: String(options.token ?? credential.token) },
          },
        );
        if (options.stdin !== undefined) processResult.child.stdin?.end(options.stdin);
        const { stdout } = await processResult;
        return JSON.parse(stdout) as Record<string, unknown>;
      };
      const exportFile = async (artifactId: string, format: string) => {
        const output = join(root, `${artifactId}.${format}`);
        const result = await cli([
          'live',
          'export',
          '--artifact',
          artifactId,
          '--format',
          format,
          '--output',
          output,
        ]);
        const bytes = await readFile(output);
        expect(result).toMatchObject({ output, byteCount: bytes.length });
        expect(bytes.length).toBeGreaterThan(0);
        return bytes;
      };
      const create = (type: string, ...args: string[]) =>
        cli([
          'live',
          'create',
          '--workspace',
          'workspace-main',
          '--type',
          type,
          '--title',
          `Test ${type}`,
          '--description',
          'Live integration test',
          ...args,
        ]);
      const auth = { authorization: `Bearer ${String(credential.token)}` };
      const api = '/api/v1/live/artifacts';
      const get = (path: string) => fetch(`${baseUrl}${api}/${path}`, { headers: auth });
      const post = (path: string, body: unknown) =>
        fetch(`${baseUrl}${api}${path}`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const { artifactId } = await create('doc');
      const artifact = String(artifactId);
      const history = async (id = artifact) =>
        (await cli(['artifacts', 'history', '--artifact', id])).items as {
          revisionId: string;
          kind: string;
        }[];
      const trashId = String((await create('doc')).artifactId);
      await cli(['artifacts', 'delete', '--artifact', trashId, '--confirm', trashId]);
      const recover = [
        'artifacts',
        'recover',
        '--artifact',
        trashId,
        '--idempotency-key',
        'recover-live',
      ];
      const recovered = await cli(recover);
      expect(recovered).toMatchObject({ artifact: { artifactId: trashId, kind: 'live' } });
      expect(await cli(recover)).toMatchObject({ artifact: recovered.artifact });
      for (const [liveType, op] of [
        ['doc', 'insertBlock'],
        ['slides', 'addSlide'],
        ['sheet', 'setCells'],
        ['data', 'upsertTile'],
        ['board', 'createShapes'],
      ]) {
        const response = await post(`/${artifact}/edits`, { liveType, operations: [{ op }] });
        expect(response.status, liveType).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { code: 'INVALID_REQUEST', message: 'The request is invalid.' },
        });
      }
      const insert = (blockId: string, text: string, afterBlockId: string | null) => ({
        op: 'insertBlock',
        blockId,
        afterBlockId,
        block: { type: 'paragraph', content: [{ type: 'text', text }] },
      });
      const validEdit = { liveType: 'doc', operations: [insert('first', 'first', null)] };
      expect((await post('/invalid/edits', validEdit)).status).toBe(400);
      for (const field of ['status', 'idempotencyKey'])
        expect(
          (await post(`/${artifact}/edits`, { ...validEdit, [field]: 'x'.repeat(129) })).status,
        ).toBe(400);

      const importText = (liveType: string, content: string) =>
        post('', {
          workspaceId: 'workspace-main',
          liveType,
          title: 'Markdown import',
          description: 'Imported content',
          importContent: { format: 'markdown', content },
        });
      const docImport = await importText('doc', '# Imported heading\n\n- One\n- Two');
      expect(docImport.status).toBe(201);
      const importedDoc = String(((await docImport.json()) as { artifactId: string }).artifactId);
      await expect(
        (await get(`${importedDoc}/content?format=markdown`)).json(),
      ).resolves.toMatchObject({
        content: expect.stringContaining('# Imported heading'),
      });
      const editedImport = await post(`/${importedDoc}/edits`, {
        ...validEdit,
        operations: [insert('first', 'first', null), insert('second', 'second', 'first')],
        idempotencyKey: 'edit-imported-doc',
      });
      expect(editedImport.status).toBe(200);
      await expect(editedImport.json()).resolves.toMatchObject({
        committedSequence: 1,
        committedProgress: 2,
      });
      expect((await importText('doc', '<img src=x onerror=alert(1)>')).status).toBe(400);
      expect((await importText('doc', '[unsafe](javascript:alert%281%29)')).status).toBe(400);
      for (const imageUrl of ['https://example.test/photo.png', '//shelf.invalid/photo.png']) {
        const externalImage = await importText('doc', `![Photo](${imageUrl})`);
        expect(externalImage.status).toBe(400);
        expect(await externalImage.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST', details: [{ field: 'importContent/content' }] },
        });
      }
      expect((await importText('slides', 'é'.repeat(132_000))).status).toBe(400);
      const slideImport = await importText('slides', '# First\n\n&#60;h1&#62;\n\n---\n\n# Second');
      expect(slideImport.status).toBe(201);
      const deck = String(((await slideImport.json()) as { artifactId: string }).artifactId);
      const exportPath = `/${deck}/export?format=html`;
      expect((await fetch(`${baseUrl}${api}${exportPath}`)).status).toBe(401);
      const htmlExport = await get(exportPath.slice(1));
      expect(htmlExport.status).toBe(200);
      expect(htmlExport.headers.get('content-disposition')).toContain('shelf-deck.html');
      expect(htmlExport.headers.get('content-type')).toContain('text/html');
      expect(htmlExport.headers.get('content-length')).toBeNull();
      const html = await htmlExport.text();
      expect(html).toContain('<h1>First</h1>');
      expect(html).toContain('&lt;h1&gt;');
      expect(html).toContain('<h1>Second</h1>');
      expect(html).toContain('href="#slide-2"');

      expect((await exportFile(deck, 'html')).toString()).toBe(html);
      expect((await exportFile(deck, 'pptx')).subarray(0, 2).toString()).toBe('PK');
      expect((await exportFile(deck, 'markdown')).toString()).toContain('# First');
      expect((await exportFile(artifact, 'docx')).subarray(0, 2).toString()).toBe('PK');
      await cli([
        'profiles',
        'set',
        'default',
        '--workspace',
        'workspace-main',
        '--credential-env',
        'SHELF_TOKEN',
      ]);
      const mcpOutput = join(root, 'mcp-deck.html');
      const { stdout: mcpResult } = await exec(
        process.execPath,
        ['apps/cli/test/live-export-mcp.mjs', deck, mcpOutput],
        { cwd, env: { ...environment, SHELF_TOKEN: String(credential.token) } },
      );
      expect(JSON.parse(mcpResult)).toMatchObject({
        output: mcpOutput,
        byteCount: Buffer.byteLength(html),
      });
      expect(await readFile(mcpOutput, 'utf8')).toBe(html);

      const initial = (await history())[0];
      expect(initial?.kind).toBe('live');
      expect(await cli(['artifacts', 'show', '--artifact', artifact])).toMatchObject({
        kind: 'live',
        liveType: 'doc',
      });
      const requestEditTicket = (id: string, engine: string) =>
        fetch(`${baseUrl}/api/v1/live/tickets`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(credential.token)}`,
          },
          body: JSON.stringify({ artifactId: id, engine, permission: 'edit' }),
        });
      const mintTicket = async (id: string, engine: string) => {
        const response = await requestEditTicket(id, engine);
        expect(response.status).toBe(200);
        const { ticket } = (await response.json()) as { ticket: string };
        return ticket;
      };
      const attach = async (id = artifact) => {
        const ticket = await mintTicket(id, 'yjs');
        const peer = connect(baseUrl, id, ticket);
        peers.push(peer);
        await vi.waitFor(() => expect(peer.provider.synced).toBe(true), { timeout: 4_000 });
        return peer;
      };
      const recoveredWriter = await attach(trashId);
      addParagraph(recoveredWriter.document, 'Edit after recovery');
      await vi.waitFor(() => expect(recoveredWriter.saved).toContain('saved: 1'));
      expect(await cli(recover)).toMatchObject({ artifact: recovered.artifact });
      expect(await history(trashId)).toHaveLength(1);
      await cli(['live', 'checkpoint', '--artifact', trashId]);
      expect(await history(trashId)).toHaveLength(2);
      recoveredWriter.dispose();
      const first = await attach();
      const second = await attach();
      addParagraph(first.document, 'Committed paragraph');
      await vi.waitFor(() =>
        expect(second.document.getXmlFragment('default').toString()).toBe(
          '<paragraph>Committed paragraph</paragraph>',
        ),
      );
      await vi.waitFor(() => expect(first.saved).toContain('saved: 1'));
      first.dispose();
      expect(await history()).toHaveLength(1);
      second.dispose();
      await vi.waitFor(async () => expect(await history()).toHaveLength(2), { timeout: 2_000 });
      const stale = await attach();
      const staleSecond = await attach();
      const restoreArgs = [
        'live',
        'restore',
        '--artifact',
        artifact,
        '--revision',
        String(initial?.revisionId),
        '--idempotency-key',
        'restore-initial',
      ];
      const restored = await cli(restoreArgs);
      expect(restored).toMatchObject({ epoch: 2, previousEpoch: 1 });
      expect(await cli(restoreArgs)).toEqual(restored);
      await vi.waitFor(() => {
        expect(stale.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE);
        expect(staleSecond.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE);
      });
      const fresh = await attach();
      const freshSecond = await attach();
      expect(fresh.document.getXmlFragment('default').length).toBe(0);
      expect(freshSecond.document.getXmlFragment('default').length).toBe(0);
      const slots = join(root, 'slots.json');
      await writeFile(
        slots,
        JSON.stringify([{ slotName: 'revenue', mode: 'replace', schema: { type: 'object' } }]),
      );
      const storedRows = [{ cents: 123, label: 'x'.repeat(270_000) }, { cents: 456 }];
      const data = String((await create('data', '--slots', slots)).artifactId);
      const slotArgs = ['--artifact', data, '--slot', 'revenue'];
      expect(
        await cli(
          [
            'live',
            'slots',
            'set',
            ...slotArgs,
            '--schema',
            '-',
            '--mode',
            'replace',
            '--stale-after',
            '2hr',
          ],
          { stdin: '{"type":"object"}' },
        ),
      ).toMatchObject({ slot: { updatedAt: null, staleAfter: 7200, stale: false } });
      const pushed = await cli(
        ['live', 'push', ...slotArgs, '--file', '-', '--idempotency-key', 'push-revenue'],
        { stdin: JSON.stringify(storedRows) },
      );
      expect(pushed).toMatchObject({ version: 1, rowCount: 2, updatedAt: expect.any(String) });
      const freshness = { updatedAt: pushed.updatedAt, staleAfter: 7200, stale: false };
      const slotRead = (command: string, ...args: string[]) =>
        cli(['live', 'slots', command, ...slotArgs, ...args]);
      const summary = {
        slotName: 'revenue',
        mode: 'replace',
        rowCap: 10000,
        retainVersions: 50,
        latestVersion: { version: 1, rowCount: 2 },
        ...freshness,
      };
      const slotList = ['live', 'slots', 'list', '--artifact', data];
      expect(await cli(['live', 'show', '--artifact', data])).toMatchObject({
        liveType: 'data',
        title: 'Test data',
        epoch: 1,
        editMode: 'open',
        openGroup: null,
        latestSealedRevisionId: (await history(data))[0]?.revisionId,
        slots: [summary],
      });
      expect(await cli(slotList)).toMatchObject({ items: [summary] });
      expect(await slotRead('show')).toMatchObject({
        slot: { ...summary, schema: { type: 'object' } },
      });
      for (const command of [
        ['live', 'show', '--artifact', data],
        slotList,
        ...['show', 'versions', 'rows'].map((name) => ['live', 'slots', name, ...slotArgs]),
      ]) {
        await expect(cli(command, { token: editor.token })).rejects.toMatchObject({
          code: 4,
          stdout: '',
          stderr: expect.stringContaining('AUTHORIZATION_DENIED'),
        });
      }
      await expect(slotRead('rows')).rejects.toMatchObject({
        code: 5,
        stderr: expect.stringContaining('Raw rows are unavailable'),
      });
      const shareData = async (key: string, accessType: string, target: object) => {
        const response = await fetch(
          `${baseUrl}/api/v1/workspaces/workspace-main/artifacts/${data}/shares`,
          {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': key },
            body: JSON.stringify({ accessType, target }),
          },
        );
        expect(response.status).toBe(201);
        return (await response.json()) as { publicCode: string; shareId: string; url: string };
      };
      const latest = await shareData('data-latest-public', 'public', { mode: 'latest' });
      const protectedLatest = await shareData('data-latest-protected', 'protected', {
        mode: 'latest',
      });
      const protectedBase = `${baseUrl}/api/v1/public/shares/${protectedLatest.shareId}`;
      const session = await fetch(`${protectedBase}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: '11111111-1111-4111-8111-111111111111',
          secret: new URL(protectedLatest.url, baseUrl).hash.slice(1),
        }),
      });
      expect(session.ok).toBe(true);
      const cookie = session.headers.getSetCookie()[0]?.split(';')[0] ?? '';
      const publicBase = (code: string) =>
        `${baseUrl}/api/v1/public/shares/by-selector/${code}/live`;
      const publicSlot = `${publicBase(latest.publicCode)}/slots/revenue`;
      const protectedSlot = () =>
        fetch(`${protectedBase}/live/slots/revenue`, { headers: { cookie } });
      expect((await fetch(publicSlot)).status).toBe(404);
      expect((await protectedSlot()).status).toBe(404);
      expect(await (await get(`${data}/slots/revenue`)).json()).toMatchObject({ rows: storedRows });
      const editData = (idempotencyKey: string, operations: object[]) =>
        post(`/${data}/edits`, {
          liveType: 'data',
          idempotencyKey,
          operations,
        });
      const tile = { type: 'text', title: 'Revenue', text: 'Revenue data', slot: 'revenue' };
      expect(
        (await editData('data-reference', [{ op: 'upsertTile', tileId: 'revenue', tile }])).ok,
      ).toBe(true);
      const current = await fetch(publicSlot, { signal: AbortSignal.timeout(3_000) });
      expect(current.status).toBe(200);
      expect(await current.json()).toMatchObject({ version: 1, fields: [], rows: storedRows });
      expect(await (await protectedSlot()).json()).toMatchObject({ rows: storedRows });
      const etag = current.headers.get('etag');
      expect(etag).toBeTruthy();
      const conditional = () => fetch(publicSlot, { headers: { 'if-none-match': etag ?? '' } });
      expect((await conditional()).status).toBe(304);
      expect(await cli(['live', 'show', '--artifact', data])).toMatchObject({
        openGroup: {
          groupId: expect.any(String),
          openedAt: expect.any(String),
          lastEditAt: expect.any(String),
        },
      });
      const firstRows = await slotRead('rows', '--limit', '1');
      expect(firstRows).toMatchObject({
        ...freshness,
        version: 1,
        rowCount: 2,
        rows: [storedRows[0]],
        nextCursor: expect.any(String),
      });
      expect((await fetch(`${publicSlot}/rows`)).status).toBe(404);
      const checkpoint = await cli(['live', 'checkpoint', '--artifact', data]);
      const pin = await shareData('data-pinned-public', 'public', {
        mode: 'pinned',
        revisionId: checkpoint.revisionId ?? (await history(data))[0]?.revisionId,
      });
      const pinnedBase = publicBase(pin.publicCode);
      expect(await (await fetch(`${pinnedBase}/data`)).json()).toMatchObject({
        tiles: { revenue: tile },
      });
      const pinned = await fetchStreamingSealedRows(`${pinnedBase}/slots/revenue`, storedRows);
      expect(await pinned.json()).toMatchObject({
        version: 1,
        fields: ['cents', 'label'],
        rows: storedRows,
      });
      await cli(['live', 'push', ...slotArgs, '--file', '-', '--idempotency-key', 'push-later'], {
        stdin: '[{"cents":789}]',
      });
      expect(await slotRead('rows')).toMatchObject({
        version: 2,
        rows: [{ cents: 789 }],
        nextCursor: null,
      });
      expect(await slotRead('rows', '--cursor', String(firstRows.nextCursor))).toMatchObject({
        version: 1,
        rows: [storedRows[1]],
        nextCursor: null,
      });
      expect(await slotRead('rows', '--version', '1')).toMatchObject({ rows: storedRows });
      const versionPage = await slotRead('versions', '--limit', '1');
      expect(versionPage).toMatchObject({
        updatedAt: expect.any(String),
        staleAfter: 7200,
        stale: false,
        items: [
          { version: 2, rowCount: 1, actorId: expect.any(String), createdAt: expect.any(String) },
        ],
        nextCursor: expect.any(String),
      });
      await expect(
        slotRead('rows', '--cursor', String(versionPage.nextCursor)),
      ).rejects.toMatchObject({ code: 5 });
      expect(await slotRead('versions', '--cursor', String(versionPage.nextCursor))).toMatchObject({
        items: [{ version: 1, rowCount: 2 }],
        nextCursor: null,
      });
      expect(
        (await editData('data-unreference', [{ op: 'deleteTile', tileId: 'revenue' }])).ok,
      ).toBe(true);
      expect((await conditional()).status).toBe(404);
      expect((await protectedSlot()).status).toBe(404);
      expect((await get(`${data}/slots/revenue`)).status).toBe(200);
      await cli(['live', 'checkpoint', '--artifact', data]);

      const boardId = String((await create('board')).artifactId);
      expect(JSON.parse((await exportFile(boardId, 'tldr')).toString())).toMatchObject({
        tldrawFileFormatVersion: 1,
      });
      const initialBoard = (await history(boardId))[0];
      expect(initialBoard?.kind).toBe('live');
      const openBoard = async () => {
        const ticket = await mintTicket(boardId, 'tldraw');
        const socket = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/api/v1/live/connect`, {
          origin,
        });
        boards.push(socket);
        const events: unknown[] = [];
        const assembler = new JsonChunkAssembler();
        socket.on('message', (bytes) => {
          const message = assembler.handleMessage(bytes.toString());
          if (message !== null && 'data' in message) events.push(message.data);
        });
        await once(socket, 'open');
        socket.send(
          JSON.stringify({
            type: 'connect',
            connectRequestId: 'board',
            protocolVersion: 8,
            schema: boardSchema.serialize(),
            lastServerClock: -1,
            artifactId: boardId,
            engine: 'tldraw',
            ticket,
          }),
        );
        await vi.waitFor(() => expect(events[0]).toMatchObject({ type: 'connect' }));
        return { socket, events };
      };
      const editBoard = async ({ socket, events }: Awaited<ReturnType<typeof openBoard>>) => {
        socket.send(
          JSON.stringify({
            type: 'push',
            clientClock: 1,
            diff: {
              'page:runtime': [
                'put',
                {
                  typeName: 'page',
                  id: 'page:runtime',
                  name: 'Runtime page',
                  index: 'a2',
                  meta: {},
                },
              ],
            },
          }),
        );
        await vi.waitFor(() =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: 'custom',
              data: expect.objectContaining({ type: 'saved', sequence: 1 }),
            }),
          ),
        );
      };
      for (const [count, code] of [
        [1, 'INVALID_REQUEST'],
        [998, 'LIVE_STATE_TOO_LARGE'],
      ] as const) {
        const { socket, events } = await openBoard();
        const rejected = once(socket, 'close');
        const diff = Object.fromEntries(
          Array.from({ length: count }, (_, index) => {
            const id = `asset:rejected-${index}`;
            return [
              id,
              [
                'put',
                {
                  typeName: 'asset',
                  id,
                  type: 'image',
                  meta: {},
                  props: {
                    src: `/api/v1/live/${boardId}/assets/${index.toString(16).padStart(64, '0')}`,
                    w: 1,
                    h: 1,
                    mimeType: 'image/png',
                    name: id,
                    isAnimated: false,
                  },
                },
              ],
            ];
          }),
        );
        socket.send(JSON.stringify({ type: 'push', clientClock: 1, diff }));
        const [closeCode, reason] = await rejected;
        expect([closeCode, String(reason)]).toEqual([TLSyncErrorCloseEventCode, code]);
        expect(events).not.toContainEqual(
          expect.objectContaining({
            data: expect.objectContaining({ type: 'saved' }),
          }),
        );
      }
      const original = await openBoard();
      expect(JSON.stringify(original.events[0])).not.toContain('asset:rejected-');
      const boardEdit = {
        liveType: 'board',
        idempotencyKey: 'agent-edit-http',
        operations: [
          {
            op: 'createShapes',
            shapes: [
              {
                shapeId: 'http-group',
                shape: {
                  type: 'group',
                  props: {},
                },
              },
            ],
          },
        ],
      };
      const agentBoard = String((await create('board')).artifactId);
      const agentEdit = [
        'live',
        'edit',
        '--artifact',
        agentBoard,
        '--ops',
        '-',
        '--idempotency-key',
        boardEdit.idempotencyKey,
      ];
      const boardInput = {
        stdin: JSON.stringify([
          {
            op: 'createShapes',
            shapes: [
              {
                shapeId: 'review',
                shape: { type: 'geo', x: 20, y: 40, props: { w: 220, h: 120, text: 'Review' } },
              },
              { shapeId: 'next', shape: { type: 'note', props: { text: 'Next step' } } },
              { shapeId: 'agenda', shape: { type: 'text', props: { text: 'Agenda' } } },
            ],
          },
          {
            op: 'updateShapes',
            shapes: [{ shapeId: 'review', shape: { props: { color: 'orange' } } }],
          },
          { op: 'updateShapes', shapes: [{ shapeId: 'next', shape: { props: { text: 'Done' } } }] },
        ]),
        token: editor.token,
      };
      await expect(cli([...agentEdit, '--type', 'doc'], boardInput)).rejects.toMatchObject({
        code: 5,
        stderr: expect.stringContaining('The operation type does not match the artifact.'),
      });
      await expect(
        cli([...agentEdit.slice(0, -1), 'bad-board-props'], {
          ...boardInput,
          stdin: JSON.stringify([
            {
              op: 'createShapes',
              shapes: [{ shapeId: 'bad', shape: { type: 'geo', props: { w: 'wide' } } }],
            },
          ]),
        }),
      ).rejects.toMatchObject({ code: 5, stderr: expect.stringContaining('"field":"props.w"') });
      expect(await cli(agentEdit, boardInput)).toMatchObject({ committedProgress: 3 });
      const readBoard = await cli(['live', 'read', '--artifact', agentBoard, '--format', 'tldr']);
      expect(readBoard.content).toMatchObject({
        records: expect.arrayContaining([
          expect.objectContaining({
            id: 'shape:review',
            props: expect.objectContaining({
              color: 'orange',
              geo: 'rectangle',
              w: 220,
              h: 120,
              richText: toRichText('Review'),
            }),
          }),
          expect.objectContaining({
            id: 'shape:next',
            props: expect.objectContaining({ scale: 1, richText: toRichText('Done') }),
          }),
          expect.objectContaining({
            id: 'shape:agenda',
            props: expect.objectContaining({ autoSize: true, richText: toRichText('Agenda') }),
          }),
        ]),
      });
      expect(await history(agentBoard)).toHaveLength(1);
      const agentCheckpoint = await cli(['live', 'checkpoint', '--artifact', agentBoard]);
      expect(agentCheckpoint.revisionId).toBe((await history(agentBoard))[0]?.revisionId);
      expect(await history(agentBoard)).toHaveLength(2);

      const shapes = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          shapeId: `batch-${index}`,
          shape: { type: 'group', props: {} },
        }));
      const batchEdit = (count: number) =>
        post(`/${agentBoard}/edits`, {
          liveType: 'board',
          idempotencyKey: `batch-${count}`,
          operations: [
            {
              op: 'createShapes',
              shapes:
                count > 500
                  ? Array.from({ length: count }, () => ({
                      shapeId: 'x',
                      shape: { type: 'group', props: {} },
                    }))
                  : shapes(count),
            },
          ],
        });
      const oversized = await batchEdit(20_000);
      expect(oversized.status).toBe(400);
      expect(await oversized.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      const splitBatch = await post(`/${agentBoard}/edits`, {
        liveType: 'board',
        idempotencyKey: 'split-batch',
        operations: [
          { op: 'createShapes', shapes: shapes(500) },
          { op: 'updateShapes', shapes: [{ shapeId: 'batch-0', shape: { x: 1 } }] },
        ],
      });
      expect(await splitBatch.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      const batchStart = performance.now();
      const accepted = await batchEdit(500);
      const batchMs = Math.round(performance.now() - batchStart);
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      expect(batchMs).toBeLessThan(3_000);
      process.stdout.write(`500-shape board HTTP request: ${batchMs} ms\n`);

      await editBoard(original);
      const edited = await post(`/${boardId}/edits`, boardEdit);
      expect(edited.status, await edited.clone().text()).toBe(200);
      const originalEdit = await edited.json();
      expect(originalEdit).toMatchObject({
        epoch: 1,
        committedSequence: 2,
        committedProgress: 1,
      });
      const nextEdit = await post(`/${boardId}/edits`, {
        ...boardEdit,
        idempotencyKey: 'agent-edit-http-next',
        operations: [{ op: 'updateShapes', shapes: [{ shapeId: 'http-group', shape: { x: 20 } }] }],
      });
      expect(nextEdit.status, await nextEdit.clone().text()).toBe(200);
      await expect(nextEdit.json()).resolves.toMatchObject({ committedSequence: 3 });
      const replayed = await post(`/${boardId}/edits`, boardEdit);
      expect(replayed.status, await replayed.clone().text()).toBe(200);
      await expect(replayed.json()).resolves.toEqual(originalEdit);
      await vi.waitFor(() =>
        expect(JSON.stringify(original.events)).toContain('"shape:http-group"'),
      );
      await expect((await get(`${boardId}/content?format=tldr`)).json()).resolves.toMatchObject({
        format: 'tldr',
        content: {
          tldrawFileFormatVersion: 1,
          schema: boardSchema.serialize(),
          records: expect.arrayContaining([expect.objectContaining({ id: 'shape:http-group' })]),
        },
      });
      const boardCheckpoint = await cli(['live', 'checkpoint', '--artifact', boardId]);
      const boardHistory = await history(boardId);
      expect(boardHistory).toHaveLength(2);
      expect(boardCheckpoint.revisionId).toBe(boardHistory[0]?.revisionId);
      const boardDisconnected = once(original.socket, 'close');
      const restoreBoard = [
        'artifacts',
        'restore',
        '--workspace',
        'workspace-main',
        '--artifact',
        boardId,
        '--revision',
        String(initialBoard?.revisionId),
        '--idempotency-key',
        'restore-board',
      ];
      const boardRestore = await cli(restoreBoard);
      expect(boardRestore).toMatchObject({
        revisionNumber: 3,
        sourceRevisionId: initialBoard?.revisionId,
        replayed: false,
      });
      expect(await cli(restoreBoard)).toMatchObject({
        revisionId: boardRestore.revisionId,
        revisionNumber: 3,
        replayed: true,
      });
      await boardDisconnected;
      const newBoard = await openBoard();
      expect(JSON.stringify(newBoard.events[0])).not.toContain('page:runtime');
      await editBoard(newBoard);

      const offline = ['--confirm-offline', 'installation-main'];
      await expect(runAdmin(['live', 'seal-all', ...offline])).rejects.toMatchObject({
        stderr: expect.stringContaining('Stop the Shelf API'),
      });
      addParagraph(fresh.document, 'Before drain');
      await vi.waitFor(() => expect(fresh.saved).toContain('saved: 1'));
      await server.close();
      const {
        rows: [boardState],
      } = await databasePool.query<{ state: Buffer }>(
        'select state from shelf_live_state where artifact_id = $1',
        [boardId],
      );
      await databasePool.query('update shelf_live_state set state = $2 where artifact_id = $1', [
        boardId,
        Buffer.from('{'),
      ]);
      const recoveredServer = await createBuiltServer(config, { grouping: { idleMs: 15_000 } });
      restarted.push(recoveredServer);
      const startupErrors = vi.spyOn(recoveredServer.app.log, 'error');
      baseUrl = await recoveredServer.start();
      expect(startupErrors).toHaveBeenCalledWith(
        {
          err: expect.objectContaining({
            message: expect.stringContaining('Could not seal live edit group'),
          }),
        },
        expect.any(String),
      );
      startupErrors.mockRestore();
      const unavailable = await requestEditTicket(boardId, 'tldraw');
      expect(unavailable.status).toBe(503);
      await expect(unavailable.json()).resolves.toMatchObject({
        error: { code: 'SERVICE_UNAVAILABLE', retryable: true },
      });
      expect((await requestEditTicket(artifact, 'yjs')).status).toBe(200);
      expect(await history()).toHaveLength(4);
      expect(await history(boardId)).toHaveLength(3);
      await databasePool.query('update shelf_live_state set state = $2 where artifact_id = $1', [
        boardId,
        boardState?.state,
      ]);
      await vi.waitFor(async () => expect(await history(boardId)).toHaveLength(4), {
        timeout: 3_000,
      });
      await vi.waitFor(async () =>
        expect((await requestEditTicket(boardId, 'tldraw')).status).toBe(200),
      );
      await recoveredServer.close();

      const sheetServer = await createBuiltServer(config, { grouping: { idleMs: 15_000 } });
      restarted.push(sheetServer);
      baseUrl = await sheetServer.start();
      const sheetId = String((await create('sheet', '--slots', slots)).artifactId);
      const sheetRows = join(root, 'sheet-rows.json');
      const slotRows = [{ cents: 123, padding: 'x'.repeat(270_000) }];
      await writeFile(sheetRows, JSON.stringify(slotRows));
      await cli([
        'live',
        'push',
        '--artifact',
        sheetId,
        '--slot',
        'revenue',
        '--file',
        sheetRows,
        '--idempotency-key',
        'push-sheet-revenue',
      ]);
      const sheet = await attach(sheetId);
      const operations = join(root, 'sheet-binding.json');
      await writeFile(
        operations,
        JSON.stringify([
          { op: 'bindRange', start: 'A1', end: 'A1', slot: 'revenue', fields: ['cents'] },
        ]),
      );
      await cli([
        'live',
        'edit',
        '--artifact',
        sheetId,
        '--ops',
        operations,
        '--idempotency-key',
        'bind-sheet-revenue',
      ]);
      const model = sheetModel(sheet.document);
      // A second projection lets the identical final content seal as a new revision.
      await vi.waitFor(() => expect(model.bindings.size).toBe(1));
      await expect(
        cli(['live', 'slots', 'rows', '--artifact', sheetId, '--slot', 'revenue']),
      ).rejects.toMatchObject({
        code: 5,
        stderr: expect.stringContaining('Raw rows are unavailable'),
      });
      const list = ['artifacts', 'list', '--workspace', 'workspace-main'];
      expect(await cli([...list, '--kind', 'live', '--live-type', 'sheet'])).toMatchObject({
        items: [{ artifactId: sheetId, kind: 'live', liveType: 'sheet' }],
        nextCursor: null,
      });
      const staticPath = join(root, 'static-list.txt');
      await writeFile(staticPath, 'Static artifact');
      const staticResult = await cli([
        'publish',
        '--workspace',
        'workspace-main',
        '--file',
        staticPath,
        '--title',
        'Static list test',
        '--description',
        'Static list fixture',
        '--idempotency-key',
        'static-list-test',
      ]);
      expect(await cli([...list, '--kind', 'static'])).toMatchObject({
        items: [{ artifactId: staticResult.artifactId, kind: 'file' }],
        nextCursor: null,
      });
      const artifactPage = await cli([...list, '--kind', 'live', '--limit', '1']);
      expect(artifactPage.nextCursor).toEqual(expect.any(String));
      await expect(
        cli([...list, '--kind', 'static', '--cursor', String(artifactPage.nextCursor)]),
      ).rejects.toMatchObject({ code: 5 });
      expect(
        (await cli([...list, '--kind', 'live', '--cursor', String(artifactPage.nextCursor)])).items,
      ).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'live' })]));
      expect((await exportFile(sheetId, 'csv')).toString()).toContain('123');
      expect((await exportFile(sheetId, 'xlsx')).subarray(0, 2).toString()).toBe('PK');
      await cli(['live', 'checkpoint', '--artifact', sheetId]);
      const online = (await history(sheetId))[0]?.revisionId;
      const cell = sheetCellId(model.rows.get(0), model.columns.get(1));
      model.cells.set(cell, { input: 'different' });
      await vi.waitFor(() => expect(sheet.saved).toContain('saved: 2'));
      await cli(['live', 'checkpoint', '--artifact', sheetId]);
      model.cells.delete(cell);
      await vi.waitFor(() => expect(sheet.saved).toContain('saved: 3'));
      await sheetServer.close();
      expect(await runAdmin(['live', 'seal-all', ...offline])).toMatchObject({
        status: 'sealed',
        revisionIds: [expect.any(String)],
      });
      const backupServer = await createBuiltServer(config, { grouping: { idleMs: 15_000 } });
      restarted.push(backupServer);
      baseUrl = await backupServer.start();
      const sealed = (await history(sheetId))[0]?.revisionId;
      expect(sealed).not.toBe(online);
      const readSnapshotFile = async (id: string | undefined, path: string) => {
        if (id === undefined) throw new Error('Missing sealed sheet revision.');
        const output = join(root, 'downloaded-sheet-snapshot');
        const result = await cli([
          'folders',
          'download',
          '--revision',
          id,
          '--path',
          path,
          '--output',
          output,
          '--overwrite',
        ]);
        const content = await readFile(output, 'utf8');
        expect(result).toMatchObject({
          operation: 'folders.download',
          revisionId: id,
          path,
          byteCount: Buffer.byteLength(content),
        });
        return content;
      };
      const content = await readSnapshotFile(online, 'content.json');
      expect(JSON.parse(content)).toMatchObject({
        cells: [],
        bindingValues: 'slots',
        bindings: [
          [expect.any(String), expect.objectContaining({ slot: 'revenue', fields: ['cents'] })],
        ],
      });
      expect(await readSnapshotFile(sealed, 'content.json')).toBe(content);
      const slotIndex = await readSnapshotFile(online, 'slots.json');
      const references = JSON.parse(slotIndex) as { path: string }[];
      expect(references).toMatchObject([{ slotName: 'revenue', version: 1 }]);
      expect(await readSnapshotFile(sealed, 'slots.json')).toBe(slotIndex);
      const payloadPath = references[0]?.path;
      if (payloadPath === undefined) throw new Error('Missing bound slot payload.');
      expect(JSON.parse(await readSnapshotFile(sealed, payloadPath))).toEqual(slotRows);

      const legacySheetId = String((await create('sheet')).artifactId);
      const legacyDatabase = createPostgresDatabase({ connectionString: url.href });
      const legacyDoc = new Y.Doc();
      const slotNames = Array.from({ length: 998 }, (_, index) => `legacy-${index}`);
      try {
        const repositories = createPostgresLiveRepositories(legacyDatabase);
        const key = { artifactId: legacySheetId, epoch: 1 };
        const stored = await repositories.readState(legacySheetId);
        if (stored === undefined) throw new Error('Missing sheet state.');
        Y.applyUpdate(legacyDoc, stored.state.state);
        const legacyModel = sheetModel(legacyDoc);
        for (const [index, slot] of slotNames.entries()) {
          const row = legacyModel.rows.get(Math.floor(index / 26));
          const column = legacyModel.columns.get(index % 26);
          legacyModel.bindings.set(sheetCellId(row, column), {
            slot,
            rows: [row],
            columns: [column],
            fields: ['cents'],
          });
        }
        // Seed data written by an older server, beyond today's declaration and binding limits.
        await databasePool.query(
          `insert into shelf_live_slots (artifact_id, slot_name, schema, mode, row_cap, retain_versions)
          select $1, name, '{}'::jsonb, 'replace', 100, 1 from unnest($2::text[]) as slots(name)`,
          [legacySheetId, slotNames],
        );
        await databasePool.query(
          `insert into shelf_live_slot_versions (artifact_id, slot_name, version, actor_id,
            idempotency_key, request_hash, inline_rows, row_count)
          select $1, name, 1, 'legacy-owner', 'legacy', 'legacy', '[{"cents":123}]'::jsonb, 1
            from unnest($2::text[]) as slots(name)`,
          [legacySheetId, slotNames],
        );
        await repositories.transaction(legacySheetId, async (tx) => {
          const groupId = crypto.randomUUID();
          const at = new Date(Date.now() - 120_000);
          const actorId = 'legacy-owner';
          const sequence = await tx.append({
            ...key,
            actorId,
            update: Y.encodeStateAsUpdate(legacyDoc),
          });
          await tx.openGroup({ ...key, groupId, openedAt: at });
          await tx.recordStep({
            ...key,
            groupId,
            stepId: crypto.randomUUID(),
            actorId,
            startedAt: at,
            endedAt: at,
            firstSequence: sequence,
          });
          await tx.extendGroup({ ...key, groupId, lastEditAt: at, throughSequence: sequence });
        });
      } finally {
        legacyDoc.destroy();
        await legacyDatabase.destroy();
      }
      await expect(cli(['live', 'checkpoint', '--artifact', legacySheetId])).rejects.toMatchObject({
        stderr: expect.stringContaining('LIVE_STATE_TOO_LARGE'),
      });
      expect(await history(legacySheetId)).toHaveLength(1);
      const repair = await post(`/${legacySheetId}/edits`, {
        liveType: 'sheet',
        idempotencyKey: 'repair-legacy-sheet',
        operations: slotNames.slice(0, -1).map((_, index) => ({
          op: 'unbindRange',
          start: `${columnName(index % 26)}${Math.floor(index / 26) + 1}`,
        })),
      });
      expect(repair.status, await repair.clone().text()).toBe(200);
      expect(await repair.json()).toMatchObject({ committedSequence: 2 });
      // The scheduled seal retry may finish before the explicit checkpoint.
      await cli(['live', 'checkpoint', '--artifact', legacySheetId]);
      const repairedHistory = await history(legacySheetId);
      expect(repairedHistory).toHaveLength(2);
      const repairedRevision = repairedHistory[0]?.revisionId;
      expect(JSON.parse(await readSnapshotFile(repairedRevision, 'slots.json'))).toMatchObject([
        { slotName: 'legacy-997', version: 1, path: 'slots/legacy-997.json' },
      ]);
      expect(JSON.parse(await readSnapshotFile(repairedRevision, 'slots/legacy-997.json'))).toEqual(
        [{ cents: 123 }],
      );

      const backupEdit = await attach();
      addParagraph(backupEdit.document, 'Combined backup edit');
      await vi.waitFor(() => expect(backupEdit.saved).toContain('saved: 2'));
      await backupServer.close();
      const backup = join(root, 'backup');
      await expect(
        runAdmin(['backup', 'create', '--output', backup, ...offline]),
      ).rejects.toMatchObject({ code: 1 });
      const candidate = await createBuiltServer(config);
      restarted.push(candidate);
      const output: string[] = [];
      let startBlocked = false;
      const backupExit = await runShelfAdmin(
        ['node', 'shelf-admin', 'backup', 'create', '--seal-all', '--output', backup, ...offline],
        {
          env: environment,
          stdout: (line) => output.push(line),
          stderr: (line) => {
            throw new Error(line);
          },
          async readStdin() {
            return '';
          },
          async backupCommandRunner(command) {
            if (command.command === 'pg_dump') {
              await expect(candidate.start()).rejects.toThrow(
                'Offline live maintenance is in progress.',
              );
              expect(candidate.app.server.listening).toBe(false);
              startBlocked = true;
            }
            return runBackupCommand(command);
          },
        },
      );
      expect(backupExit).toBe(0);
      expect(startBlocked).toBe(true);
      const created = JSON.parse(output.join('')) as Record<string, unknown>;
      expect(created.status).toBe('created');
      url.pathname = `/${restoredDatabase}`;
      const restoredEnv = {
        ...environment,
        DATABASE_URL: url.href,
        SHELF_STORAGE_LOCAL_ROOT: join(root, 'restored'),
      };
      expect(
        await runAdmin(['backup', 'restore', '--from', backup, ...offline], restoredEnv),
      ).toMatchObject({ status: 'restored', referencedContent: created.referencedContent });
      expect(await runAdmin(['reconcile', 'scan'], restoredEnv)).toMatchObject({
        summary: {
          healthyReferenced: created.referencedContent,
          missingReferenced: 0,
        },
      });
    } finally {
      for (const peer of peers) peer.dispose();
      for (const socket of boards) socket.terminate();
      await server.close();
      await Promise.all(restarted.map((instance) => instance.close()));
      await databasePool.end();
      await admin.query(`drop database if exists ${restoredDatabase} with (force)`);
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);

it.skipIf(adminUrl === undefined)(
  'edits existing bearer permissions and invalidates live edit tickets and sockets',
  async () => {
    const { createShelfServer: createBuiltServer } = await import('../dist/server.js');
    const root = await mkdtemp(join(tmpdir(), 'shelf-credential-runtime-'));
    const database = `shelf_credential_runtime_${randomBytes(8).toString('hex')}`;
    const admin = new Pool({ connectionString: adminUrl });
    const url = new URL(adminUrl as string);
    url.pathname = `/${database}`;
    const installationId = 'installation-main';
    const workspaceId = 'workspace-main';
    const origin = 'http://127.0.0.1';
    const env = {
      ...process.env,
      DATABASE_URL: url.href,
      SHELF_STORAGE_DRIVER: 'local',
      SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
      SHELF_INSTALLATION_ID: installationId,
      SHELF_AUTH_BASE_URL: origin,
      SHELF_AUTH_SECRET: 'runtime-live-auth-secret-at-least-32-characters',
      SHELF_SHARE_SIGNING_KEY: 'runtime-live-share-key-at-least-32-characters',
      SHELF_PRIVACY_KEY: 'runtime-live-privacy-key-at-least-32-characters',
    };
    const runAdmin = (args: string[]) =>
      exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], { cwd, env });
    const db = createPostgresDatabase({ connectionString: url.href });
    const repository = new PostgresAuthRepository(db);
    const credentials = createAccessCredentialService({ repository });
    const peers: ReturnType<typeof connect>[] = [];
    let server: Awaited<ReturnType<typeof createShelfServer>> | undefined;
    try {
      await admin.query(`create database ${database}`);
      await runAdmin(['migrate']);
      const password = 'test-credential-owner-password';
      const passwordFile = join(root, 'owner-password');
      await writeFile(passwordFile, password, { mode: 0o600 });
      await runAdmin([
        'owner',
        'bootstrap',
        '--email',
        'owner@example.test',
        '--name',
        'Owner',
        '--password-file',
        passwordFile,
        '--grant',
        'workspace-main:revision.read',
        '--grant',
        'workspace-main:file.publish',
        '--grant',
        'read-only:revision.read',
      ]);
      server = await createBuiltServer({ ...(await loadShelfServerConfig(env)), port: 0 });
      const baseUrl = await server.start();
      const json = { 'content-type': 'application/json', origin };
      const signIn = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ email: 'owner@example.test', password }),
      });
      expect(signIn.status).toBe(200);
      const headers = {
        ...json,
        cookie: signIn.headers
          .getSetCookie()
          .map((cookie) => cookie.split(';')[0])
          .join('; '),
      };
      const session = await fetch(`${baseUrl}/api/v1/dashboard/session`, { headers });
      expect(session.status).toBe(200);
      const sessionBody = await session.json();
      expect(sessionBody).toMatchObject({
        workspaces: [
          { workspaceId: 'read-only', actions: ['revision.read'] },
          { workspaceId, actions: ['file.publish', 'live.edit', 'live.push', 'revision.read'] },
        ],
      });
      const { actorId: ownerId } = sessionBody as { actorId: string };
      const read = { workspaceId, action: 'revision.read' } as const;
      const publish = { workspaceId, action: 'file.publish' } as const;
      const edit = { workspaceId, action: 'live.edit' } as const;
      const initial = [read, publish];
      const editable = [...initial, edit];
      const expiresAt = new Date(Date.now() + 3_600_000);
      const issue = (actorName: string, expiry = expiresAt, createdByActorId = ownerId) =>
        credentials.issueAgent({
          installationId,
          actorName,
          createdByActorId,
          grants: initial,
          expiresAt: expiry,
        });
      const agent = await issue('Legacy agent');
      const sibling = await credentials.rotate({
        credentialId: agent.credentialId,
        rotatedByActorId: ownerId,
      });
      const patch = (
        credentialId: string,
        expectedGrants: DashboardCredentialGrant[],
        grants: DashboardCredentialGrant[],
        requestHeaders: HeadersInit = headers,
        scope?: string,
      ) =>
        fetch(`${baseUrl}/api/v1/access-credentials/${credentialId}`, {
          method: 'PATCH',
          headers: requestHeaders,
          body: JSON.stringify({ grants, expectedGrants, workspaceId: scope }),
        });
      const agentRequest = (path: string, token: string, body?: object) =>
        fetch(`${baseUrl}/api/v1${path}`, {
          ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
          headers: { ...json, authorization: `Bearer ${token}` },
        });
      const create = (token: string) =>
        agentRequest('/live/artifacts', token, {
          workspaceId,
          liveType: 'doc',
          title: 'Credential test',
          description: 'Permission regression',
        });

      expect((await create(agent.token)).status).toBe(403);
      expect((await patch(agent.credentialId, initial, [])).status).toBe(400);
      expect(
        (
          await patch(agent.credentialId, initial, [
            ...initial,
            { workspaceId: 'read-only', action: 'live.push' },
          ])
        ).status,
      ).toBe(403);
      expect(
        (
          await patch(agent.credentialId, initial, [
            ...initial,
            { workspaceId: 'workspace-other', action: 'live.edit' },
          ])
        ).status,
      ).toBe(403);
      const expired = await issue('Expired agent', new Date(0));
      const revoked = await issue('Revoked agent');
      await credentials.revoke({ credentialId: revoked.credentialId, revokedByActorId: ownerId });
      for (const target of [expired, revoked]) {
        expect((await patch(target.credentialId, initial, editable)).status).toBe(404);
      }
      const anotherCreator = await issue('Another creator');
      const outsideOwnerScope = await issue(
        'Other creator token',
        expiresAt,
        anotherCreator.actorId,
      );
      expect((await patch(outsideOwnerScope.credentialId, initial, editable)).status).toBe(403);
      await repository.createHumanActor({
        installationId: 'installation-other',
        actorId: 'actor-other-owner',
        actorName: 'Other owner',
        authUserId: 'test-other-auth-user',
        createdAt: new Date(),
      });
      const foreign = await credentials.issueAgent({
        installationId: 'installation-other',
        actorName: 'Other installation agent',
        createdByActorId: 'actor-other-owner',
        grants: initial,
      });
      expect((await patch(foreign.credentialId, initial, editable)).status).toBe(403);
      expect(
        (
          await patch(agent.credentialId, initial, editable, {
            ...json,
            authorization: `Bearer ${agent.token}`,
          })
        ).status,
      ).toBe(403);

      const prior = await repository.findInstallationCredential(installationId, agent.credentialId);
      expect(prior?.lastUsedAt).toBeInstanceOf(Date);
      const added = await patch(agent.credentialId, initial, editable);
      expect(added.status).toBe(200);
      expect(await added.json()).toEqual({
        credentialId: agent.credentialId,
        actorId: agent.actorId,
        actorName: 'Legacy agent',
        createdAt: prior?.createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        revokedAt: null,
        lastUsedAt: prior?.lastUsedAt?.toISOString(),
        grantsUpdatedAt: expect.any(String),
        grants: editable,
      });
      expect((await patch(agent.credentialId, initial, [read])).status).toBe(400);
      expect((await create(sibling.token)).status).toBe(403);
      const created = await create(agent.token);
      expect(created.status).toBe(201);
      const { artifactId } = (await created.json()) as { artifactId: string };
      const ticket = () =>
        agentRequest('/live/tickets', agent.token, {
          artifactId,
          engine: 'yjs',
          permission: 'edit',
        });
      const mint = async () => {
        const response = await ticket();
        expect(response.status).toBe(200);
        return ((await response.json()) as { ticket: string }).ticket;
      };
      const open = connect(baseUrl, artifactId, await mint());
      peers.push(open);
      await vi.waitFor(() => expect(open.provider.synced).toBe(true));
      const unused = await mint();

      expect((await patch(agent.credentialId, editable, [read])).status).toBe(200);
      await vi.waitFor(() => expect(open.closeCodes).toHaveLength(1), { timeout: 2_000 });
      expect((await ticket()).status).toBe(403);
      expect((await create(agent.token)).status).toBe(403);
      expect(
        (await agentRequest(`/live/artifacts/${artifactId}/settings`, agent.token)).status,
      ).toBe(200);
      expect(
        await repository.hasGrant({
          installationId,
          actorId: agent.actorId,
          credentialId: agent.credentialId,
          ...publish,
        }),
      ).toBe(false);
      expect(
        await repository.hasGrant({
          installationId,
          actorId: sibling.actorId,
          credentialId: sibling.credentialId,
          ...publish,
        }),
      ).toBe(true);

      expect((await patch(agent.credentialId, [read], editable)).status).toBe(200);
      const stale = connect(baseUrl, artifactId, unused);
      peers.push(stale);
      await vi.waitFor(() => expect(stale.closeCodes).toHaveLength(1));
      expect(stale.provider.synced).toBe(false);
      expect(
        (await repository.listAuthEvents(installationId)).filter(
          (event) => event.eventType === 'access-credential.grants-updated',
        ),
      ).toMatchObject(
        Array.from({ length: 3 }, () => ({
          actorId: agent.actorId,
          performedByActorId: ownerId,
          credentialId: agent.credentialId,
        })),
      );

      for (const newWorkspaceId of ['private', 'scaleup']) {
        const response = await fetch(`${baseUrl}/api/v1/workspaces`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ workspaceId: newWorkspaceId }),
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          workspaceId: newWorkspaceId,
          actions: ['file.publish', 'revision.read', 'live.edit', 'live.push'],
        });
      }
      const privateRead = { workspaceId: 'private', action: 'revision.read' } as const;
      const privateEdit = { workspaceId: 'private', action: 'live.edit' } as const;
      const scaleupPublish = { workspaceId: 'scaleup', action: 'file.publish' } as const;
      const scoped = await credentials.issueAgent({
        installationId,
        actorName: 'Multi-workspace agent',
        createdByActorId: ownerId,
        grants: [privateRead, scaleupPublish],
      });
      for (const [expected, next] of [
        [[privateRead], [privateEdit, scaleupPublish]],
        [[privateRead, scaleupPublish], [privateEdit]],
      ]) {
        const response = await patch(scoped.credentialId, expected, next, headers, 'private');
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: 'INVALID_REQUEST',
            message: expect.stringContaining('requested workspace'),
          },
        });
      }
      const scopedEdit = await patch(
        scoped.credentialId,
        [privateRead],
        [privateEdit],
        headers,
        'private',
      );
      expect(scopedEdit.status).toBe(200);
      expect(await scopedEdit.json()).toMatchObject({
        grants: expect.arrayContaining([privateEdit, scaleupPublish]),
      });
      await expect(
        repository.findInstallationCredential(installationId, scoped.credentialId),
      ).resolves.toMatchObject({ grants: [privateEdit, scaleupPublish] });
      expect((await patch(scoped.credentialId, [privateEdit], [], headers, 'private')).status).toBe(
        200,
      );
      const lastGrant = await patch(scoped.credentialId, [scaleupPublish], [], headers, 'scaleup');
      expect(lastGrant.status).toBe(400);
      await expect(
        repository.findInstallationCredential(installationId, scoped.credentialId),
      ).resolves.toMatchObject({ grants: [scaleupPublish] });
    } finally {
      for (const peer of peers) peer.dispose();
      await server?.close();
      await db.destroy();
      await admin.query(`drop database if exists ${database}`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  45_000,
);
